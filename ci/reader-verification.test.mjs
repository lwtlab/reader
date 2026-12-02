import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {generateKeyPairSync,createPublicKey,createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,symlinkSync,copyFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {TASKS,BUILD_REPOSITORY,SOURCE_REPOSITORY,binding,digest,fingerprint,resolvePullRequest,verifyMergeParents,resultFromSummary,validateResult,reportState,dispatchNeeded} from './reader-verification.mjs';
import {github,readReceipt,resolveInput,liveBinding,report,poll} from './reader-verification-control.mjs';
import {decryptLog} from './log-crypto.mjs';

const value=binding({head:'a'.repeat(40),base:'b'.repeat(40),tested:'c'.repeat(40),pr:267,workflow:'d'.repeat(40)});
const policy={trustedAssociations:['OWNER','MEMBER','COLLABORATOR']};
const pull=()=>({number:267,state:'open',author_association:'OWNER',mergeable:true,merge_commit_sha:value.tested,head:{sha:value.head,repo:{full_name:SOURCE_REPOSITORY}},base:{sha:value.base,ref:'main',repo:{full_name:SOURCE_REPOSITORY}}});
const summary=()=>({status:'PASS',profile:'full',source:{head:value.tested,dirty:false},sourceAfter:{head:value.tested,dirty:false},inputs:{sha256:'e'.repeat(64)},inputsAfter:{sha256:'e'.repeat(64)},tasks:TASKS.map(id=>({id,status:'PASS',exitCode:0,durationMs:10}))});
const receipt=()=>resultFromSummary(summary(),value,'success',Buffer.from('synthetic summary'));
const url='https://github.com/lwtlab/reader/actions/runs/123/attempts/1';
const stateInput=()=>({result:receipt(),value,job:'success',run:{id:123,run_attempt:1,repository:{full_name:BUILD_REPOSITORY},head_sha:value.workflow,workflow_id:456,event:'workflow_dispatch'},expectedRun:123,attempt:1,workflowId:456,live:{head:value.head,base:value.base},latest:{target_url:url,description:`full pending ${fingerprint(value)}`}});

test('only exact same-repository trusted PR inputs and verified merge parents are accepted',()=>{
  assert.deepEqual(resolvePullRequest(pull(),value.head,value.workflow,policy,value.base),value);
  verifyMergeParents({sha:value.tested,parents:[{sha:value.base},{sha:value.head}]},value);
  for(const mutate of [p=>p.state='closed',p=>p.author_association='CONTRIBUTOR',p=>p.head.repo.full_name='attacker/fork',p=>p.base.ref='other',p=>p.mergeable=false,p=>p.merge_commit_sha=null,p=>p.head.sha='f'.repeat(40)]) {
    const p=pull();mutate(p);assert.throws(()=>resolvePullRequest(p,value.head,value.workflow,policy,value.base));
  }
  assert.throws(()=>verifyMergeParents({sha:value.tested,parents:[{sha:value.head},{sha:value.base}]},value));
  assert.throws(()=>resolvePullRequest(pull(),'main; echo private',value.workflow,policy,value.base));
});
test('all 33 fresh tasks and exact clean immutable source/input equality are required',()=>{
  validateResult(receipt(),value);
  for(const mutate of [s=>s.status='FAIL',s=>s.profile='push',s=>s.reusedFrom={},s=>s.tasks.pop(),s=>s.tasks[0].status='REUSED',s=>s.tasks[0].exitCode=1,s=>s.tasks[0].id=s.tasks[1].id,s=>s.source.dirty=true,s=>s.source.head=value.head,s=>s.sourceAfter.dirty=true,s=>s.inputsAfter.sha256='f'.repeat(64)]) {
    const s=summary();mutate(s);assert.equal(resultFromSummary(s,value,'success',Buffer.from('s')).status,'FAIL');
  }
  for(const outcome of ['failure','cancelled','skipped',''])assert.equal(resultFromSummary(summary(),value,outcome,Buffer.from('s')).status,'FAIL');
  assert.equal(resultFromSummary(null,value,'success').status,'FAIL');
});
test('public receipts exclude private test text, errors, paths, and arbitrary fields',()=>{
  const s=summary();s.failure='PRIVATE_EXCEPTION';s.source.account='PRIVATE_ACCOUNT';s.tasks[0].reason='PRIVATE_REASON';s.tools={path:'PRIVATE_PATH'};
  const output=resultFromSummary(s,value,'failure',Buffer.from('private summary'));
  assert.doesNotMatch(JSON.stringify(output),/PRIVATE_/);
  for(const mutate of [r=>r.extra='PRIVATE',r=>r.tasks[0].reason='PRIVATE',r=>r.binding.head='f'.repeat(40),r=>r.tasks[0].id='PRIVATE',r=>r.summarySha256='PRIVATE']) {
    const r=receipt();mutate(r);assert.throws(()=>validateResult(r,value));
  }
});
test('failed or cancelled jobs, invalid run provenance, and stale PR heads cannot report green',()=>{
  assert.equal(reportState(stateInput()).state,'success');
  for(const job of ['failure','cancelled','skipped','timed_out'])assert.equal(reportState({...stateInput(),job}).state,'failure');
  assert.equal(reportState({...stateInput(),live:{head:'f'.repeat(40),base:value.base}}).state,'error');
  assert.equal(reportState({...stateInput(),live:{head:value.head,base:'f'.repeat(40)}}).state,'error');
  assert.equal(reportState({...stateInput(),latest:{target_url:'newer run'}}),null);
  for(const mutate of [x=>x.run.id++,x=>x.run.run_attempt++,x=>x.run.repository.full_name='attacker/repo',x=>x.run.head_sha='f'.repeat(40),x=>x.run.workflow_id++,x=>x.run.event='pull_request']) {
    const x=stateInput();mutate(x);assert.throws(()=>reportState(x));
  }
});
test('polling deduplicates failures and active results; new source/base/workflow invalidates the old result',()=>{
  assert(dispatchNeeded(null,value));
  for(const state of ['pending','success','failure','error'])assert.equal(dispatchNeeded({state,description:`full FAIL ${fingerprint(value)}`},value),false);
  for(const key of ['head','base','tested','workflow'])assert(dispatchNeeded({description:`full PASS ${fingerprint(value)}`},{...value,[key]:'f'.repeat(40)}));
});
test('main dispatch rejects arbitrary branches and only accepts current main',async()=>{
  const api=async route=>{assert(route.endsWith('git/ref/heads/main'));return {object:{sha:value.head}};};
  assert.equal((await resolveInput(api,{source:value.head,pr:0,workflow:value.workflow})).tested,value.head);
  await assert.rejects(resolveInput(api,{source:value.base,pr:0,workflow:value.workflow}));
});
test('PR snapshot base may lag main; resolve verifies merge parents against the authoritative Git ref',async()=>{
  const current='f'.repeat(40);
  const api=async route=>{
    if(route.endsWith('pulls/267'))return pull();
    if(route.endsWith('git/ref/heads/main'))return {object:{sha:current}};
    if(route.endsWith(`git/commits/${value.tested}`))return {sha:value.tested,parents:[{sha:current},{sha:value.head}]};
    assert.fail('Unexpected route');
  };
  const resolved=await resolveInput(api,{source:value.head,pr:267,workflow:value.workflow});
  assert.equal(resolved.base,current);
});
test('completion checks also ignore the stale PR base snapshot and read the live Git ref',async()=>{
  const current='f'.repeat(40);
  const api=async route=>route.endsWith('/pulls/267')?pull():{object:{sha:current}};
  assert.deepEqual(await liveBinding(api,value),{head:value.head,base:current});
});
test('automatic discovery defaults off and an enabled poll dispatches only exact unverified inputs',async()=>{
  assert.deepEqual(await poll(()=>assert.fail('Disabled polling must not read private data'),value.workflow),{dispatched:0,disabled:true});
  const sent=[];
  const api=async(route,method,body)=>{
    if(method==='POST'){sent.push(body);return {};}
    if(route.includes('pulls?'))return [];
    if(route.endsWith('git/ref/heads/main'))return {object:{sha:value.head}};
    if(route.endsWith('git/ref/heads/reader-public-full-verification'))return {object:{sha:value.workflow}};
    if(route.includes('/statuses?'))return [];
    assert.fail('Unexpected API route');
  };
  assert.deepEqual(await poll(api,value.workflow,{enabled:true}),{dispatched:1});
  assert.deepEqual(sent,[{ref:'reader-public-full-verification',inputs:{source_ref:value.head,pr_number:'0',workflow_sha:value.workflow}}]);
});
test('controller errors never echo authenticated response content',async()=>{
  const api=github('SYNTHETIC_TOKEN',async(_url,options)=>{assert.match(options.headers.Authorization,/SYNTHETIC_TOKEN/);return {ok:false,status:403,text:async()=> 'PRIVATE_RESPONSE'};});
  await assert.rejects(api('repos/lwtlab/lwt-core/pulls/267'),error=>error.code==='HTTP_403'&&!String(error).includes('PRIVATE_RESPONSE')&&!String(error).includes('SYNTHETIC_TOKEN'));
});
test('only safe GitHub reads retry transient failures; writes and authorization failures do not retry',async()=>{
  let reads=0;const pauses=[];
  const api=github('TOKEN',async()=>++reads<3?{ok:false,status:503}:{ok:true,status:200,json:async()=>({ready:true})},{pause:async ms=>pauses.push(ms)});
  assert.deepEqual(await api('repos/lwtlab/reader'),{ready:true});assert.equal(reads,3);assert.deepEqual(pauses,[1000,2000]);
  let writes=0;const write=github('TOKEN',async()=>{writes++;return {ok:false,status:503};},{pause:async()=>assert.fail('Writes cannot retry')});
  await assert.rejects(write('repos/lwtlab/reader/actions/workflows/test/dispatches','POST',{ref:'main'}));assert.equal(writes,1);
  let denied=0;const auth=github('TOKEN',async()=>{denied++;return {ok:false,status:403};},{pause:async()=>assert.fail('Authorization cannot retry')});
  await assert.rejects(auth('repos/lwtlab/reader'));assert.equal(denied,1);
});
test('truncated GitHub JSON reads retry without exposing response bytes',async()=>{
  let calls=0;
  const api=github('TOKEN',async()=>({ok:true,status:200,json:async()=>{if(++calls===1)throw new SyntaxError('SYNTHETIC_PRIVATE_BODY');return {ready:true};}}),{pause:async()=>{}});
  assert.deepEqual(await api('repos/lwtlab/reader'),{ready:true});assert.equal(calls,2);
  let invalid=0;const broken=github('TOKEN',async()=>({ok:true,status:200,json:async()=>{invalid++;throw new SyntaxError('SYNTHETIC_PRIVATE_BODY');}}),{pause:async()=>{}});
  await assert.rejects(broken('repos/lwtlab/reader'),error=>error.code==='API_RESPONSE_INVALID'&&!String(error).includes('SYNTHETIC_PRIVATE_BODY'));assert.equal(invalid,3);
});
test('merge metadata readiness retries are bounded and never substitute a changed PR head',async()=>{
  let pulls=0;const pauses=[];
  const api=async route=>{
    if(route.endsWith('/pulls/267')){const p=pull();if(++pulls<3)p.merge_commit_sha=null;return p;}
    if(route.endsWith('git/ref/heads/main'))return {object:{sha:value.base}};
    if(route.includes('/git/commits/'))return {sha:value.tested,parents:[{sha:value.base},{sha:value.head}]};
    assert.fail('Unexpected route');
  };
  assert.deepEqual(await resolveInput(api,{source:value.head,pr:267,workflow:value.workflow},{pause:async ms=>pauses.push(ms)}),value);
  assert.equal(pulls,3);assert.deepEqual(pauses,[1000,2000]);
  let unavailable=0;
  await assert.rejects(resolveInput(async route=>{if(route.endsWith('/pulls/267')){unavailable++;return {...pull(),merge_commit_sha:null};}return {object:{sha:value.base}};},{source:value.head,pr:267,workflow:value.workflow},{pause:async()=>{}}),error=>error.code==='MERGE_NOT_READY');
  assert.equal(unavailable,3);
  let rejected=0;
  await assert.rejects(resolveInput(async route=>{if(route.endsWith('/pulls/267')){rejected++;return {...pull(),head:{sha:'f'.repeat(40),repo:{full_name:SOURCE_REPOSITORY}}};}return {object:{sha:value.base}};},{source:value.head,pr:267,workflow:value.workflow},{pause:async()=>assert.fail('Changed source cannot retry')}));
  assert.equal(rejected,1);
});
test('artifact digest, run binding, exact ZIP name and redirect authentication are enforced',async()=>{
  const temp=mkdtempSync(path.join(tmpdir(),'reader-receipt-test-'));
  try {
    writeFileSync(path.join(temp,'verification.json'),JSON.stringify(receipt()));
    execFileSync('zip',['-q','result.zip','verification.json'],{cwd:temp});const bytes=readFileSync(path.join(temp,'result.zip'));
    const row={id:999,name:'reader-full-result-123-1',expired:false,workflow_run:{id:123,head_sha:value.workflow},digest:`sha256:${digest(bytes)}`,size_in_bytes:bytes.length};
    const transport=async(address,options)=>{
      if(String(address).startsWith('https://api.github.com/')) {assert.equal(options.headers.Authorization,'Bearer TOKEN');return {status:302,headers:new Headers({location:'https://example.test/signed'})};}
      assert.equal(options.headers,undefined);return {ok:true,body:(async function*(){yield bytes;})()};
    };
    assert.deepEqual(await readReceipt(async()=>({artifacts:[row]}),value,123,1,'TOKEN',transport),receipt());
    // One bounded reader serves the independent legacy and native profiles.
    // Its caller still validates each returned payload against that profile.
    const prefixes=['reader-llama-cpu-result','reader-reliability-result','reader-native-tts-result',
      ...['linux-x64-cpu','linux-arm64-cpu','macos-x64-cpu','macos-arm64-cpu','macos-arm64-metal','windows-x64-cpu','windows-arm64-cpu'].map(id=>`reader-native-tts-platform-${id}`)];
    for(const prefix of prefixes)assert.deepEqual(await readReceipt(async()=>({artifacts:[{...row,name:`${prefix}-123-1`}]}),value,123,1,'TOKEN',transport,{prefix}),receipt());
    for(const prefix of ['reader-native-tts-platform-windows-arm64-cuda','reader-native-tts-platform-linux-x64-cpu-extra','reader-reliability-result-extra'])await assert.rejects(readReceipt(async()=>assert.fail('Unknown prefixes must be rejected before network access'),value,123,1,'TOKEN',transport,{prefix}));
    for(const changed of [{...row,digest:`sha256:${'0'.repeat(64)}`},{...row,expired:true},{...row,workflow_run:{id:456,head_sha:value.workflow}}])await assert.rejects(readReceipt(async()=>({artifacts:[changed]}),value,123,1,'TOKEN',transport));
    writeFileSync(path.join(temp,'private.txt'),'PRIVATE');execFileSync('zip',['-q','result.zip','private.txt'],{cwd:temp});
    const extra=readFileSync(path.join(temp,'result.zip'));await assert.rejects(readReceipt(async()=>({artifacts:[{...row,digest:`sha256:${digest(extra)}`,size_in_bytes:extra.length}]}),value,123,1,'TOKEN',async(address,options)=>String(address).startsWith('https://api.github.com/')?transport(address,options):{ok:true,body:(async function*(){yield extra;})()}));
  } finally {rmSync(temp,{recursive:true,force:true});}
});
test('discovery-only operation excludes every execution resolver across all scopes',()=>{
  const yaml=readFileSync(new URL('../.github/workflows/reader-private-verify.yml',import.meta.url),'utf8');
  const jobs=['resolve','resolve-reliability','resolve-checks','resolve-native','resolve-auth-probe'];
  // These stored GitHub conditions use JavaScript-compatible comparisons plus
  // contains/fromJSON. Exercise the actual expressions, rather than a copy.
  const conditions=jobs.map(id=>{
    const match=yaml.match(new RegExp(`^  ${id}:\\n    if: ([^\\n]+)`,'m'));assert(match,`${id} condition missing`);
    return [id,new Function('github','inputs','contains','fromJSON',`return (${match[1]});`)];
  });
  const select=(event,operation,scope)=>conditions.filter(([,run])=>run({event_name:event},{operation,scope},(list,value)=>list.includes(value),JSON.parse)).map(([id])=>id);
  const expected={full:'resolve','llama-cpu':'resolve','sync-journey':'resolve-reliability','large-library':'resolve-reliability','playback-soak':'resolve-reliability','reliability-discovery':null,'public-integration':'resolve-checks','release-privacy':'resolve-checks','checks-discovery':null,'native-tts':'resolve-native','native-auth-probe':'resolve-auth-probe','native-toolchain-probe':'resolve-auth-probe','':'resolve'};
  for(const [scope,id] of Object.entries(expected)){
    assert.deepEqual(select('workflow_dispatch','poll',scope),[],`poll must only discover: ${scope}`);
    assert.deepEqual(select('schedule',undefined,scope),[],`schedule must only discover: ${scope}`);
    assert.deepEqual(select('workflow_dispatch','verify',scope),id?[id]:[],`verify must select one matching resolver: ${scope}`);
  }
});
test('missing evidence reports error and a newer pending run cannot be overwritten',async()=>{
  const posts=[];let statusReads=0;
  const api=async(route,method,body)=>{
    if(method==='POST'){posts.push(body);return {};}
    if(route.endsWith('/pulls/267'))return pull();
    if(route.endsWith('/git/ref/heads/main'))return {object:{sha:value.base}};
    if(route.includes('/statuses?')){statusReads++;return [{context:'reader-public/full',target_url:statusReads>1?'newer':url,description:`full pending ${fingerprint(value)}`}];}
    if(route.endsWith('/actions/runs/123'))return stateInput().run;
    if(route.includes('/actions/workflows/'))return {id:456};
    if(route.includes('/artifacts?'))return {artifacts:[]};
    if(route.includes('/jobs?'))return {jobs:[{name:'Full private Reader verification',conclusion:'cancelled'}]};
    throw new Error('Unexpected route');
  };
  assert.equal(await report(api,value,{run:123,attempt:1,job:'cancelled',token:'TOKEN'}),'SUPERSEDED');assert.equal(posts.length,0);
  statusReads=-100;
  assert.equal(await report(api,value,{run:123,attempt:1,job:'cancelled',token:'TOKEN'}),'error');assert.equal(posts[0].state,'error');
});
test('hosted verification keeps personal credentials out of test jobs and uploads only named safe artifacts',()=>{
  const yaml=readFileSync(new URL('../.github/workflows/reader-private-verify.yml',import.meta.url),'utf8');
  const full=yaml.slice(yaml.indexOf('  full:'),yaml.indexOf('  report:'));
  assert.doesNotMatch(full,/READER_VERIFICATION_TOKEN|INTERNAL_RELEASE_PUBLISH_TOKEN|SIGNING|pull_request_target/);
  assert.match(full,/persist-credentials: false/);assert.match(full,/node ci\/private-step.mjs full-verification source node scripts\/verify.mjs --profile full/);
  for(const upload of full.split('uses: actions/upload-artifact@').slice(1))assert.match(upload,/path: verification-output\/(verification.json|diagnostics.enc.json|progress.json)/);
  const caches = full.match(/uses: actions\/cache@/g) ?? [];
  assert.equal(caches.length, 1);
  const start = full.indexOf('      - uses: actions/cache@');
  const block = full.slice(start, full.indexOf('      - name:', start));
  assert.match(block, /path: \$\{\{ runner.temp \}\}\/reader-mobile-public-cache\/_cacache/);
  assert.match(block, /key: reader-mobile-public-/);
  assert.doesNotMatch(block, /pnpm|node_modules|_logs|restore-keys/);
  assert(full.indexOf('node ci/reader-download-cache.mjs') < start);
  assert.match(full, /npm_config_cache: \$\{\{ runner.temp \}\}\/reader-mobile-public-cache/);
  assert.doesNotMatch(yaml,/pull_request_target|workflow_run:/);
});

for(const lane of ['full','example-full','selected-reader','build'])test(`${lane} initializes the exact public delivery Gitlink before executing dependent tools`,()=>{
  const workflow=lane==='build'?'desktop-candidates.yml':'reader-private-verify.yml';
  const yaml=readFileSync(new URL('../.github/workflows/'+workflow,import.meta.url),'utf8');
  const block=yaml.split(`\n  ${lane}:\n`)[1]?.split(/\n  [a-z][a-z-]*:\n/)[0];
  assert(block,`Missing ${lane} job`);
  const step=block.match(/      - name: Initialize fixed public submodules\n        run: >-\n((?:          [^\n]+\n)+)/);
  assert(step,'Missing fixed submodule preparation');
  const command=step[1].trim().split('\n').map(line=>line.trim()).join(' ');
  assert.doesNotMatch(command,/--recursive|--remote/);
  assert(block.indexOf(step[0])<block.indexOf(lane==='build'?'Verify frozen source inputs':'source node scripts/verify.mjs --profile'), 'Dependencies must precede dependent verification');
  const temp=mkdtempSync(path.join(tmpdir(),'reader-full-gitlinks-'));
  try {
    const emptyConfig=path.join(temp,'empty-git-config');writeFileSync(emptyConfig,'');
    const hooks=path.join(temp,'empty-hooks');mkdirSync(hooks);
    const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('GIT_'))),
      PATH:path.dirname(process.execPath)+path.delimiter+process.env.PATH,
      GIT_CONFIG_GLOBAL:emptyConfig,GIT_CONFIG_SYSTEM:emptyConfig,GIT_ALLOW_PROTOCOL:'file',GIT_TERMINAL_PROMPT:'0',RUNNER_TEMP:temp};
    const git=(cwd,args)=>execFileSync('git',['-c','protocol.file.allow=always','-c','user.name=Reader synthetic QA','-c','user.email=qa@example.invalid','-c','commit.gpgsign=false','-c',`core.hooksPath=${hooks}`,...args],{cwd,env,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
    const entries=[
      {name:'aspeak',url:'https://github.com/XUJiahua/aspeak.git'},
      {name:'srtparse',url:'https://github.com/XUJiahua/srtparse.git'},
      {name:'public/reader',url:'https://github.com/lwtlab/reader.git'},
      {name:'unlisted',url:'https://example.invalid/unlisted.git'},
    ];
    const repositories=path.join(temp,'repositories');mkdirSync(repositories);
    const targets=new Map();
    for(const [i,entry]of entries.entries()){
      const repo=path.join(repositories,String(i));mkdirSync(repo);git(repo,['init','--initial-branch=main']);
      if(entry.name==='public/reader'){
        mkdirSync(path.join(repo,'ci'));
        writeFileSync(path.join(repo,'ci/recheck-candidate.mjs'),'export const fixtureMarker = "reviewed-gitlink";\n');
      }else writeFileSync(path.join(repo,'authored.txt'),'Original synthetic submodule fixture.\n');
      git(repo,['add','.']);git(repo,['commit','-m','Author synthetic pinned dependency']);
      targets.set(entry.name,{repo,head:git(repo,['rev-parse','HEAD'])});
      env[`GIT_CONFIG_KEY_${i}`]=`url.${pathToFileURL(repo).href}.insteadOf`;
      env[`GIT_CONFIG_VALUE_${i}`]=entry.url;
    }
    env.GIT_CONFIG_COUNT=String(entries.length);
    const parent=path.join(temp,'parent');mkdirSync(parent);git(parent,['init','--initial-branch=main']);
    for(const entry of entries)git(parent,['submodule','add',entry.url,entry.name]);
    git(parent,['commit','-am','Pin synthetic delivery dependencies']);
    const delivery=targets.get('public/reader');
    writeFileSync(path.join(delivery.repo,'ci/recheck-candidate.mjs'),'export const fixtureMarker = "unreviewed-default-branch";\n');
    git(delivery.repo,['commit','-am','Advance the remote default branch']);
    assert.notEqual(git(delivery.repo,['rev-parse','HEAD']),delivery.head);
    git(temp,['clone','--no-local',parent,'source']);
    const source=path.join(temp,'source');
    for(const entry of entries)assert.equal(existsSync(path.join(source,entry.name,'.git')),false);
    // Execute the actual workflow shell step through its unchanged private-output
    // wrapper. Only process-local URL rewrites point Git at authored local repos.
    symlinkSync(fileURLToPath(new URL('.',import.meta.url)),path.join(temp,'ci'),'junction');
    const prepared=spawnSync('bash',['-c',command],{cwd:temp,env,encoding:'utf8',timeout:30000});
    assert.equal(prepared.status,0,prepared.stderr);
    const imported=spawnSync(process.execPath,['--input-type=module','-e',
      'const m=await import("./public/reader/ci/recheck-candidate.mjs");if(m.fixtureMarker!=="reviewed-gitlink")throw Error("Wrong public dependency revision");'],
      {cwd:source,env,encoding:'utf8',timeout:10000});
    assert.equal(imported.status,0,imported.stderr);
    for(const entry of entries.filter(entry=>entry.name!=='unlisted'))
      assert.equal(git(path.join(source,entry.name),['rev-parse','HEAD']),targets.get(entry.name).head);
    assert.equal(existsSync(path.join(source,'unlisted/.git')),false,'Unlisted submodules must stay uninitialized');
    assert.equal(git(source,['status','--porcelain']),'');
  } finally {rmSync(temp,{recursive:true,force:true});}
});
test('manual discovery uses the default-branch controller and cannot enter source execution',()=>{
  const yaml=readFileSync(new URL('../.github/workflows/reader-private-verify.yml',import.meta.url),'utf8');
  assert.match(yaml,/operation:[\s\S]*?options:\s*\n\s*- verify\s*\n\s*- poll/);
  assert.match(yaml,/if: github.event_name == 'schedule' \|\| \(github.event_name == 'workflow_dispatch' && inputs.operation == 'poll'\)/);
  assert.match(yaml,/if: github.event_name == 'workflow_dispatch' && inputs.operation != 'poll'/);
  const control=readFileSync(new URL('./reader-verification-control.mjs',import.meta.url),'utf8');
  assert.match(control,/assert.equal\(process.env.GITHUB_REF,'refs\/heads\/main'\)/);
  assert.match(control,/ref:policy.workflowRef/);
});
test('real receipt and encrypted diagnostic pipeline retains only approved synthetic locations',()=>{
  const temp=mkdtempSync(path.join(tmpdir(),'reader-encrypted-test-'));
  try {
    for(const dir of ['ci','source/.artifacts/verify/11111111-1111-1111-1111-111111111111','source/apps/reader/test-results','runtime'])mkdirSync(path.join(temp,dir),{recursive:true});
    for(const name of ['reader-verification-run.mjs','reader-verification.mjs','log-crypto.mjs'])copyFileSync(new URL(name,import.meta.url),path.join(temp,'ci',name));
    const keys=generateKeyPairSync('rsa',{modulusLength:2048});
    writeFileSync(path.join(temp,'ci/reader-full-logs-public.pem'),keys.publicKey.export({type:'spki',format:'pem'}));
    const legacy=generateKeyPairSync('rsa',{modulusLength:2048});
    writeFileSync(path.join(temp,'ci/build-logs-public.pem'),legacy.publicKey.export({type:'spki',format:'pem'}));
    const report=path.join(temp,'source/.artifacts/verify/11111111-1111-1111-1111-111111111111/summary.json');
    writeFileSync(report,JSON.stringify(summary()));
    writeFileSync(path.join(temp,'runtime/reader-private-build.log'),'SYNTHETIC_PRIVATE_LOG');
    writeFileSync(path.join(temp,'source/apps/reader/test-results/trace.zip'),'SYNTHETIC_TRACE');
    writeFileSync(path.join(temp,'source/credentials.json'),'MUST_NOT_RETAIN');
    const invoke=command=>spawnSync(process.execPath,['ci/reader-verification-run.mjs',command],{cwd:temp,encoding:'utf8',env:{...process.env,RUNNER_TEMP:path.join(temp,'runtime'),VERIFICATION_BINDING:JSON.stringify(value),VERIFICATION_OUTCOME:'success'}});
    assert.equal(invoke('receipt').status,0);assert.equal(invoke('require').status,0);
    const sealed=invoke('seal');assert.equal(sealed.status,0,sealed.stderr);assert.doesNotMatch(sealed.stdout+sealed.stderr,/SYNTHETIC_PRIVATE_LOG|SYNTHETIC_TRACE|MUST_NOT_RETAIN/);
    assert.equal(existsSync(path.join(temp,'runtime/reader-private-build.log')),false);
    const envelope=JSON.parse(readFileSync(path.join(temp,'verification-output/diagnostics.enc.json')));
    assert.throws(()=>decryptLog(envelope,legacy.privateKey));
    const archive=decryptLog(envelope,keys.privateKey);
    writeFileSync(path.join(temp,'diagnostics.tar.gz'),archive);
    const list=execFileSync('tar',['-tzf','diagnostics.tar.gz'],{cwd:temp,encoding:'utf8'});
    assert.match(list,/summary.json/);assert.match(list,/trace.zip/);assert.match(list,/reader-private-build.log/);assert.doesNotMatch(list,/credentials.json/);
    symlinkSync(path.join(temp,'source/credentials.json'),path.join(temp,'source/apps/reader/test-results/escape'));
    assert.equal(invoke('seal').status,1);
  } finally {rmSync(temp,{recursive:true,force:true});}
});

test('Reader full uses an independent retained RSA recipient',()=>{
  const key=createPublicKey(readFileSync(new URL('./reader-full-logs-public.pem',import.meta.url)));
  assert.equal(key.asymmetricKeyType,'rsa');assert(key.asymmetricKeyDetails.modulusLength>=3072);
  const der=key.export({type:'spki',format:'der'});
  assert.equal(createHash('sha256').update(der).digest('hex'),'60638e94630f09a4877cf18801870c75894d1da5d409b37983064fd8e0740655');
  const legacy=createPublicKey(readFileSync(new URL('./build-logs-public.pem',import.meta.url))).export({type:'spki',format:'der'});
  assert.notDeepEqual(der,legacy);
});
