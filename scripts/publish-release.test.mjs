import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { releaseIdentity, releaseManifest, releaseCommands } from './publish-release.mjs';

test('product tags preserve legacy Android and isolate desktop/extension latest', () => {
  assert.deepEqual(['mobile', 'desktop', 'extension'].map(product => {
    const { tag, latest } = releaseIdentity(product, '1.2.3');
    return [tag, latest];
  }), [['v1.2.3', true], ['desktop/v1.2.3', false], ['extension/v1.2.3', false]]);
  for (const version of ['v1.2.3', '1.2', '1.2.3-beta', '01.2.3', '../main']) {
    assert.throws(() => releaseIdentity('mobile', version));
  }
  assert.throws(() => releaseIdentity('unknown', '1.2.3'));
});

test('failed draft upload never publishes; plan-only never calls GitHub', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'reader-publish-cli-'));
  try {
    const log = path.join(directory, 'gh-calls.jsonl');
    const git = path.join(directory, 'git');
    const gh = path.join(directory, 'gh');
    writeFileSync(git, '#!/usr/bin/env node\nif(process.argv[2]===\'rev-parse\') console.log(\'b\'.repeat(40));\n');
    writeFileSync(gh, '#!/usr/bin/env node\nconst fs=require("node:fs"); const args=process.argv.slice(2); fs.appendFileSync(process.env.READER_TEST_GH_LOG,JSON.stringify(args)+"\\n"); if(args[0]==="api"){if(args[1].includes("/commits/"))console.log("b".repeat(40));else if(args[1].includes("/releases/tags/")){console.error("HTTP 404");process.exit(1);}else console.log("[]");} else process.exit(1);\n');
    chmodSync(git, 0o755); chmodSync(gh, 0o755);
    const asset = path.join(directory, 'reader-clipper-v1.2.3.zip');
    const notes = path.join(directory, 'notes.md');
    execFileSync('python3', ['-c', "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w') as z:z.writestr('app.js','const value = 42;')", asset]);
    writeFileSync(notes, 'Original release notes');
    const args = [new URL('./publish-release.mjs', import.meta.url).pathname, '--product', 'extension', '--version', '1.2.3', '--source-sha', 'a'.repeat(40), '--notes', notes, '--asset', asset];
    const env = { ...process.env, PATH: `${directory}${path.delimiter}${process.env.PATH}`, READER_TEST_GH_LOG: log };
    const plan = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
    assert.equal(plan.status, 0, plan.stderr);
    assert.equal(JSON.parse(plan.stdout).mode, 'plan-only');
    const originalDelivery = spawnSync(process.execPath, [...args, '--delivery-sha', 'c'.repeat(40)], { env, encoding: 'utf8' });
    assert.equal(originalDelivery.status, 0, originalDelivery.stderr);
    assert.equal(JSON.parse(originalDelivery.stdout).manifest.delivery.commit, 'c'.repeat(40));
    assert.equal(JSON.parse(originalDelivery.stdout).publisherToolSha, 'b'.repeat(40));
    const failed = spawnSync(process.execPath, [...args, '--publish'], { env, encoding: 'utf8' });
    assert.notEqual(failed.status, 0);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(calls.length, 4); // Public reachability, tag/list draft recovery, failed create.
    assert.deepEqual(calls.at(-1).slice(0, 2), ['release', 'create']);
    assert.ok(calls.at(-1).includes('--draft'));
    assert.ok(!calls.some(call => call[1] === 'edit'));
    writeFileSync(log, '');
    const token = ['ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('');
    execFileSync('python3', ['-c', "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w') as z:z.writestr('app.js',sys.argv[2])", asset, token]);
    const blocked = spawnSync(process.execPath, [...args, '--publish'], { env, encoding: 'utf8' });
    assert.notEqual(blocked.status, 0);
    assert(!blocked.stderr.includes(token));
    const blockedCalls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.ok(!blockedCalls.some(call => call[0] === 'release'), 'No secret-bearing bytes reach even a draft upload');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('release metadata binds actual bytes to distinct public and private commits', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'reader-publish-test-'));
  try {
    const asset = path.join(directory, 'reader-clipper-v1.2.3.zip');
    writeFileSync(asset, 'original synthetic archive');
    const input = { product: 'extension', version: '1.2.3', sourceSha: 'a'.repeat(40), publicSha: 'b'.repeat(40), assets: [asset] };
    const manifest = await releaseManifest(input);
    assert.equal(manifest.source.commit, input.sourceSha);
    assert.equal(manifest.delivery.commit, input.publicSha);
    assert.equal(manifest.assets[0].sha256, createHash('sha256').update('original synthetic archive').digest('hex'));
    const commands = releaseCommands(manifest, 'notes.md', [asset], 'reader-release.json');
    assert.equal(commands.length, 2);
    assert.ok(commands[0].includes('--draft'));
    assert.equal(commands[0][commands[0].indexOf('--target') + 1], input.publicSha);
    assert.ok(commands[1].includes('--draft=false'));
    assert.ok(commands[1].includes('--latest=false'));
    assert.ok(commands.every(command => command[command.indexOf('--repo') + 1] === 'lwtlab/reader'));
    await assert.rejects(releaseManifest({ ...input, sourceSha: 'main' }));
    await assert.rejects(releaseManifest({ ...input, assets: [asset, asset] }));
    await assert.rejects(releaseManifest({ ...input, product: 'mobile' }));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('the real publisher CLI scans staged bytes then overlaps gh upload processes within its budget', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'reader-publish-live-cli-'));
  try {
    const original = path.join(directory, 'original'), active = path.join(directory, 'active'), records = path.join(directory, 'records');
    mkdirSync(original); mkdirSync(active); mkdirSync(records);
    const names = ['reader-clipper-v1.2.3.zip', 'authored-one.json', 'authored-two.json', 'authored-channel.yml'];
    const assets = names.map(name => path.join(original, name));
    execFileSync('python3', ['-c', "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w') as z:z.writestr('app.js','const authored = 42;')", assets[0]]);
    for (const file of assets.slice(1)) writeFileSync(file, file.endsWith('.yml') ? 'authored: true\n' : '{"authored":true}\n');
    const expected = new Map(assets.map(file => [path.basename(file), createHash('sha256').update(readFileSync(file)).digest('hex')]));
    const notes = path.join(directory, 'notes.md'); writeFileSync(notes, 'Authored public notes');
    const git = path.join(directory, 'git'), gh = path.join(directory, 'gh');
    writeFileSync(git, '#!/usr/bin/env node\nif(process.argv[2]==="rev-parse")console.log("c".repeat(40));\n');
    writeFileSync(gh, `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=process.env.READER_TEST_REMOTE, args=process.argv.slice(2),stateFile=path.join(root,'state.json');
const state=()=>({...JSON.parse(fs.readFileSync(stateFile)),assets:fs.readdirSync(path.join(root,'records')).map(name=>JSON.parse(fs.readFileSync(path.join(root,'records',name))))});
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const log=event=>fs.appendFileSync(path.join(root,'transfers.jsonl'),JSON.stringify(event)+'\\n');
(async()=>{
 if(args[0]==='api'){
  if(args[1].includes('/commits/')){console.log('b'.repeat(40));return;}
  if(args[1].endsWith('/releases?per_page=100')){console.log(JSON.stringify(fs.existsSync(stateFile)?[state()]:[]));return;}
  if(!fs.existsSync(stateFile)){console.error('HTTP 404');process.exitCode=1;return;}
  console.log(JSON.stringify(state()));return;
 }
 if(args[1]==='create'){
  if(args.some(value=>/\\.(zip|json|yml)$/.test(value)))throw new Error('Create attempted hidden uploads');
  fs.writeFileSync(stateFile,JSON.stringify({id:123,tag_name:args[2],draft:true,prerelease:false,target_commitish:'b'.repeat(40),name:args[args.indexOf('--title')+1],body:fs.readFileSync(args[args.indexOf('--notes-file')+1],'utf8')}));
  for(const name of fs.readdirSync(path.join(root,'original')))fs.writeFileSync(path.join(root,'original',name),'Changed original after staging');
  return;
 }
 if(args[1]==='upload'){
  const file=args.at(-1),name=path.basename(file),marker=path.join(root,'active',hash(name));
  fs.writeFileSync(marker,'live');log({event:'start',name,active:fs.readdirSync(path.join(root,'active')).length});
  await new Promise(resolve=>setTimeout(resolve,250));
  const bytes=fs.readFileSync(file),sha256=hash(bytes);
  fs.writeFileSync(path.join(root,'records',hash(name)),JSON.stringify({name,size:bytes.length,state:'uploaded',digest:'sha256:'+sha256}));
  log({event:'end',name,sha256});fs.unlinkSync(marker);return;
 }
 if(args[1]==='edit'){
  if(fs.readdirSync(path.join(root,'active')).length)throw new Error('Published while an upload was live');
  const next=state();next.draft=false;delete next.assets;fs.writeFileSync(stateFile,JSON.stringify(next));return;
 }
 throw new Error('Unexpected synthetic operation');
})().catch(()=>{console.error('Synthetic transport failed');process.exitCode=1;});
`);
    chmodSync(git, 0o755); chmodSync(gh, 0o755);
    const result = spawnSync(process.execPath, [new URL('./publish-release.mjs', import.meta.url).pathname,
      '--product', 'extension', '--version', '1.2.3', '--source-sha', 'a'.repeat(40), '--notes', notes,
      ...assets.flatMap(file => ['--asset', file]), '--delivery-sha', 'b'.repeat(40), '--upload-concurrency', '2', '--publish'], {
      env: { ...process.env, PATH: `${directory}${path.delimiter}${process.env.PATH}`, READER_TEST_REMOTE: directory },
      encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.mode, 'published'); assert.equal(report.uploadConcurrency, 2);
    assert.equal(report.publisherToolSha, 'c'.repeat(40));
    assert.ok(report.uploadResults.every(file => file.status === 'UPLOADED'));
    const events = readFileSync(path.join(directory, 'transfers.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(Math.max(...events.filter(event => event.event === 'start').map(event => event.active)), 2);
    const feed = events.findIndex(event => event.event === 'start' && event.name.endsWith('.yml'));
    assert.equal(events.slice(0, feed).filter(event => event.event === 'end').length, 4);
    for (const [name, sha256] of expected) assert.equal(events.find(event => event.event === 'end' && event.name === name).sha256, sha256);
    assert.equal(JSON.parse(readFileSync(path.join(directory, 'state.json'))).draft, false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
