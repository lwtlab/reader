import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

// Fixed diagnostic lanes, never a replacement for the unchanged 33-task qualification.
const lanes={
  browser:'reader-browser-integration',
  spa:'web-spa',
};
const lane=process.argv[2];
assert(Object.hasOwn(lanes,lane),'Choose browser or spa diagnostic');
assert.match(process.env.SOURCE_REF??'',/^[a-f0-9]{40}$/);
const root=process.cwd(),load=relative=>import(pathToFileURL(path.join(root,relative)));
const runtime=await load('scripts/verify-runtime.mjs');
const {plan}=await load('scripts/verify-tasks.mjs');
const {verificationInputs}=await load('scripts/verify-reuse.mjs');
const ordered=plan('full'),byId=new Map(ordered.map(task=>[task.id,task]));
assert.equal(byId.size,ordered.length,'Duplicate diagnostic task');
const selected=new Set();
function include(id){
  const task=byId.get(id);assert(task,`Missing diagnostic task ${id}`);
  if(selected.has(id))return;selected.add(id);for(const dependency of task.dependencies)include(dependency);
}
include(lanes[lane]);
// Preserve every original prerequisite and its ordering/command/environment.
// Unrelated tasks are absent, never relabelled PASS or a full qualification.
const entries=ordered.filter(task=>selected.has(task.id)),ids=entries.map(task=>task.id);
const before=runtime.sourceState(root);assert.equal(before.head,process.env.SOURCE_REF);assert.equal(before.dirty,false);
const inputs=verificationInputs(root,entries);
const scratch=mkdtempSync(path.join(os.tmpdir(),'reader-browser-diagnostic-'));
const runId=runtime.randomUUID(),controller=new AbortController(),interrupt=()=>controller.abort();
process.once('SIGINT',interrupt);process.once('SIGTERM',interrupt);
let env,dockerReady=false,passed=false;
try{
  env=runtime.isolatedEnvironment(process.env,root,scratch,runId,await runtime.availablePort());
  env.LWT_VERIFY_ARTIFACTS_DIR=path.join(scratch,'browser');
  const tools=await runtime.preflight(root,env,'full');dockerReady=true;
  env.LWT_VERIFY_POSTGRES_IMAGE=tools.postgresImage.id;
  if(tools.linuxImage)env.LWT_VERIFY_LINUX_IMAGE=tools.linuxImage.id;
  if(tools.firefoxImage)env.LWT_VERIFY_FIREFOX_IMAGE=tools.firefoxImage.id;
  env.CLIPPER_CHROMIUM_EXECUTABLE=tools.extensionChromiumPath;
  env.READER_TEST_POSTGRES_URL=await runtime.startPostgres(root,env,runId,controller.signal);
  env.READER_TEST_POSTGRES_ISOLATED='1';env.SYNC_IDLE_TEST_PG_URL=env.READER_TEST_POSTGRES_URL;
  env.READER_TEST_SNAPSHOT_JOBS_PG='1';
  if(process.platform==='darwin'){
    const remote=await runtime.startFirefox(root,env,runId,tools.firefoxServerVersion,controller.signal);
    env.READER_TEST_FIREFOX_WS_ENDPOINT=remote.endpoint;
  }
  console.log(JSON.stringify({diagnosticOnly:true,lane,source:before.head,tasks:ids,qualificationReceipt:false}));
  const results=await runtime.executePlan(entries,{root,scratch,env,signal:controller.signal},undefined,
    result=>console.log(`[diagnostic] ${result.id}: ${result.status}`));
  passed=results.length===ids.length&&results.every(result=>result.status==='PASS');
}catch(error){console.error(error);}
finally{
  try{if(dockerReady)runtime.cleanupContainers(env,runId);}catch(error){console.error(error);passed=false;}
  try{
    assert.deepEqual(runtime.sourceState(root),before,'Diagnostic source changed');
    assert.equal(verificationInputs(root,entries).sha256,inputs.sha256,'Diagnostic inputs changed');
  }catch(error){console.error(error);passed=false;}
  rmSync(scratch,{recursive:true,force:true});process.off('SIGINT',interrupt);process.off('SIGTERM',interrupt);
}
process.exitCode=passed&&!controller.signal.aborted?0:1;
