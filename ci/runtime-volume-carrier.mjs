import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {appendFileSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {verifyUpdateCandidate} from './verify-update-candidate.mjs';

// This historical binary is a diagnostic carrier, never the new release candidate.
const approved=JSON.parse(readFileSync(new URL('./runtime-volume-baseline.json',import.meta.url))),target='darwin-x64',baseline=approved[target];
assert.equal(baseline.version,'0.26.1');assert.equal(baseline.source_ref,'ecb4a655deafa8d3150e6618cd50ac76fd5457cb');
const mode=process.argv[2];assert(['verify','run'].includes(mode));
if(mode==='verify'){
  assert.equal(process.env.GITHUB_REPOSITORY,'lwtlab/reader');assert(process.env.GITHUB_TOKEN);
  const get=async endpoint=>{const response=await fetch(`https://api.github.com/repos/lwtlab/reader/${endpoint}`,{headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${process.env.GITHUB_TOKEN}`,'X-GitHub-Api-Version':'2022-11-28'},signal:AbortSignal.timeout(30000)});assert(response.ok,`Diagnostic carrier API ${response.status}`);return response.json();};
  const [run,artifact,jobs]=await Promise.all([get(`actions/runs/${baseline.run_id}`),get(`actions/artifacts/${baseline.artifact_id}`),get(`actions/runs/${baseline.run_id}/jobs?per_page=100`)]);
  verifyUpdateCandidate(target,run,artifact,jobs.jobs,approved);
  appendFileSync(process.env.GITHUB_OUTPUT,`run_id=${baseline.run_id}\nartifact_id=${baseline.artifact_id}\n`);
  console.log('Verified historical signed carrier producer, native gates, digest and retention; diagnostic only');
}else{
  assert.equal(process.platform,'darwin');assert.equal(process.arch,'x64');
  assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
  const {verifiedInstallerArtifacts}=await import(pathToFileURL(path.resolve('apps/reader/scripts/desktop-installer-target.mjs')));
  const {verifyMacSignature}=await import(pathToFileURL(path.resolve('apps/reader/scripts/macos-signature.mjs')));
  const directory=path.resolve('../diagnostic-baseline'),index=verifiedInstallerArtifacts(directory,'darwin','x64');assert.equal(index.version,baseline.version);assert.equal(index.profile,'core');
  const signing=JSON.parse(readFileSync(path.join(directory,'desktop-macos-signing.json')));assert.equal(signing.binary.source_ref,baseline.source_ref);assert.equal(signing.version,baseline.version);
  const root=mkdtempSync(path.join(os.tmpdir(),'reader-historical-capacity-carrier-'));
  let complete=false;
  try{
    execFileSync('/usr/bin/ditto',['-x','-k',path.join(directory,'Reader-0.26.1-mac-x64-core.zip'),root],{stdio:'inherit',timeout:120000});
    const app=path.join(root,'Reader.app');await verifyMacSignature(app);
    assert.equal(execFileSync('/usr/bin/lipo',['-archs',path.join(app,'Contents/MacOS/Reader')],{encoding:'utf8',timeout:10000}).trim(),'x86_64');
    for(let attempt=1;attempt<=3;attempt++){
      console.log(JSON.stringify({kind:'historical-capacity-diagnostic',attempt,applicationVersion:baseline.version,applicationSource:baseline.source_ref,qualification:false}));
      // The fixed workflow's 35-minute hosted-job deadline bounds this diagnostic.
      // Do not kill only the smoke PID ahead of its own process/volume finally.
      execFileSync(process.execPath,[path.resolve('apps/reader/scripts/smoke-desktop-package.mjs'),path.join(app,'Contents/MacOS/Reader'),path.join(app,'Contents/Resources'),'--profile-storage-full'],{stdio:'inherit'});
    }
    complete=true;
    console.log('PASS: three historical-carrier capacity workloads; diagnostic only, not 0.26.3 Intel qualification');
  }finally{if(complete)rmSync(root,{recursive:true,force:true});else console.log('Diagnostic failed: retain the owned carrier workspace for hosted-runner teardown; no extra forced detach');}
}
