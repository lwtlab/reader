import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

// Authored stand-ins for the private verification interfaces. These controls
// test public orchestration/transport, not browser behavior or qualification.
test('browser diagnostic preserves original commands/environment, cleanup and failures inside private transport',()=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'reader browser diagnostic '));
  try{
    const scripts=path.join(root,'source/scripts');mkdirSync(scripts,{recursive:true});
    writeFileSync(path.join(scripts,'verify-runtime.mjs'),`
import assert from 'node:assert/strict';import{appendFileSync}from'node:fs';export{randomUUID}from'node:crypto';
const record=(event,value)=>appendFileSync(process.env.TRACE,JSON.stringify({event,value})+'\\n');
export const sourceState=()=>({head:process.env.SOURCE_REF,dirty:process.env.PROBE_DIRTY==='1'});
export const availablePort=async()=>31234;
export function isolatedEnvironment(ambient,root,scratch,runId,port){record('isolate',{root,scratch,runId,port});return {...ambient,SYNTH_ISOLATED:'1'};}
export async function preflight(root,env,profile){assert.equal(env.SYNTH_ISOLATED,'1');assert.equal(profile,'full');record('preflight',profile);return{postgresImage:{id:'authored-pg'},extensionChromiumPath:'authored-chrome'};}
export async function startPostgres(){record('postgres',true);return'postgres://authored';}
export async function startFirefox(){record('firefox',true);return{endpoint:'ws://authored.invalid',version:'authored'};}
export async function executePlan(entries,context,run,observe){assert.equal(context.env.READER_TEST_POSTGRES_ISOLATED,'1');assert.equal(context.env.CLIPPER_CHROMIUM_EXECUTABLE,'authored-chrome');record('execute',{entries,dataIsolated:context.env.SYNTH_ISOLATED==='1'});console.log('SYNTHETIC_PRIVATE_BROWSER_CONTEXT');return entries.map(entry=>{const result={id:entry.id,status:entry.id===process.env.PROBE_FAIL?'FAIL':'PASS'};observe(result);return result;});}
export function cleanupContainers(){record('cleanup',true);if(process.env.PROBE_CLEANUP_FAIL==='1')throw Error('Authored cleanup failure');}
`);
    writeFileSync(path.join(scripts,'verify-tasks.mjs'),`
import assert from 'node:assert/strict';
const ids=['authored-prerequisite','runtime-assets','reader-browser-integration','web-application-build','web-production-build','web-prune','web-build-artifacts','web-spa','unrelated-task'];
const tasks=ids.filter(id=>id!==process.env.PROBE_MISSING).map((id,i)=>({id,cwd:'apps/reader',command:['node','AUTHORED',id],dependencies:i===0||id==='unrelated-task'?[]:id==='reader-browser-integration'||id==='web-application-build'?['runtime-assets']:[ids[i-1]],env:id==='web-spa'?{NODE_OPTIONS:'--dns-result-order=ipv4first'}:{}}));
export function plan(profile){assert.equal(profile,'full');return tasks;}
`);
    writeFileSync(path.join(scripts,'verify-reuse.mjs'),`
let calls=0;export function verificationInputs(){return{sha256:process.env.PROBE_INPUT_DRIFT==='1'&&calls++?'changed':'stable'};}
`);
    const wrapper=fileURLToPath(new URL('./private-step.mjs',import.meta.url));
    const probe=fileURLToPath(new URL('./browser-regression-probe.mjs',import.meta.url));
    const cases=[
      {lane:'browser',status:0}, {lane:'spa',status:0},
      {lane:'browser',status:1,PROBE_FAIL:'reader-browser-integration'},
      {lane:'spa',status:1,PROBE_CLEANUP_FAIL:'1'},
      {lane:'spa',status:1,PROBE_INPUT_DRIFT:'1'},
      {lane:'browser',status:1,PROBE_DIRTY:'1'},
      {lane:'spa',status:1,PROBE_MISSING:'web-spa'},
    ];
    for(const [index,entry]of cases.entries()){
      const trace=path.join(root,`trace-${index}.jsonl`),{lane,status,...flags}=entry;
      const result=spawnSync(process.execPath,[wrapper,'browser-diagnostic','source',process.execPath,probe,lane],{
        cwd:root,env:{...process.env,RUNNER_TEMP:root,TRACE:trace,SOURCE_REF:'a'.repeat(40),...flags},encoding:'utf8',timeout:15000,
      });
      assert.equal(result.status,status,result.stdout+result.stderr);
      assert.doesNotMatch(result.stdout+result.stderr,/SYNTHETIC_PRIVATE|Authored cleanup|Diagnostic inputs/);
      const events=existsSync(trace)?readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse):[];
      if(entry.PROBE_DIRTY||entry.PROBE_MISSING){assert.equal(events.length,0);continue;}
      assert(events.some(row=>row.event==='cleanup'));
      const isolation=events.find(row=>row.event==='isolate').value;assert(!existsSync(isolation.scratch));
      const executed=events.find(row=>row.event==='execute').value;assert.equal(executed.dataIsolated,true);
      const ids=executed.entries.map(row=>row.id);
      assert.deepEqual(ids,lane==='browser'?['authored-prerequisite','runtime-assets','reader-browser-integration']:['authored-prerequisite','runtime-assets','web-application-build','web-production-build','web-prune','web-build-artifacts','web-spa']);
      for(const row of executed.entries){assert.deepEqual(row.command,['node','AUTHORED',row.id]);assert(row.dependencies.every(dep=>ids.includes(dep)));}
      assert.deepEqual(executed.entries.find(row=>row.id==='runtime-assets').dependencies,['authored-prerequisite']);
      if(lane==='spa')assert.deepEqual(executed.entries.at(-1).env,{NODE_OPTIONS:'--dns-result-order=ipv4first'});
    }
    assert.match(readFileSync(path.join(root,'reader-private-build.log'),'utf8'),/SYNTHETIC_PRIVATE_BROWSER_CONTEXT/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
