import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { retainCandidate, restoreCandidate } from './retain-candidate.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeRecheck, materializeCandidate, recheckPlan, nativeQaEnvironment } from './recheck-candidate.mjs';

const source = path.resolve('synthetic-source');
const opts = { source, sourceRef: 'a'.repeat(40), qaSource: path.resolve('synthetic-qa'), qaRef: 'b'.repeat(40), baseline: path.resolve('synthetic-baseline') };
test('native QA does not receive CI credentials or the checkpoint key', () => {
  const original = { PATH: 'synthetic-path', GITHUB_TOKEN: 'synthetic-token', GH_TOKEN: 'other-token',
    READER_CHECKPOINT_PRIVATE_KEY: 'synthetic-key', ACTIONS_RUNTIME_TOKEN: 'runtime', READER_TEST_NO_SANDBOX: '0' };
  assert.deepEqual(nativeQaEnvironment(original), { PATH: 'synthetic-path', READER_TEST_NO_SANDBOX: '0' });
  assert.equal(original.GITHUB_TOKEN, 'synthetic-token');
});
for (const target of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64']) {
  test(`${target}: replay executes fixed post-build gates without rebuilding`, () => {
    const plan = recheckPlan(target, opts);
    const ids = plan.map(t => t.id);
    for (const id of ['audit', 'service', 'window', 'installer', 'upgrade', 'saved-speech', 'storage', 'profile-storage', 'read-access', 'formats', 'corruption', 'offline', 'qa-clean', 'qa-provenance', 'privacy']) assert.ok(ids.includes(id));
    assert.equal(ids.includes('portable'), !target.startsWith('darwin'));
    for (const step of plan) {
      assert.doesNotMatch(step.command + ' ' + step.args.join(' '), /\b(?:pnpm dist|cargo|cmake|ninja|notarytool|codesign)\b/);
      assert.ok(step.timeoutMs > 0 && step.timeoutMs <= 30 * 60_000);
    }
    for (const [id, minutes] of [['window', 5], ['installer', 10], ['upgrade', 10], ['storage', 5], ['profile-storage', 5], ['offline', 12]]) assert.equal(plan.find(s => s.id === id).timeoutMs, minutes * 60_000);
    for (const id of ['window', 'storage', 'profile-storage']) {
      const step = plan.find(s => s.id === id);
      assert.ok(step.args.includes(opts.sourceRef) && step.args.includes(opts.qaRef));
    }
    assert.equal(plan.at(-1).id, 'privacy');
    assert.equal(plan.find(s => s.id === 'offline').env.READER_TEST_NO_SANDBOX, target.startsWith('darwin') ? '1' : '0');
  });
}

test('upgrade is mandatory by default and baseline rebuilding must be explicit', () => {
  assert.throws(() => recheckPlan('linux-x64', { source }));
  assert.throws(() => recheckPlan('foreign', opts));
  const plan = recheckPlan('linux-x64', { source, sourceRef: opts.sourceRef, verifyUpgrade: false });
  assert.ok(!plan.some(t => t.id === 'upgrade'));
});

test('native failure, timeout, spawn error and unexpected abort leave later gates unexecuted', async () => {
  for (const failure of [async () => ({ code: 1 }), async () => ({ code: null }), async () => { throw new Error('private synthetic diagnostic'); }]) {
    let calls = 0;
    const snapshots = [];
    const result = await executeRecheck([{ id: 'service' }, { id: 'storage' }, { id: 'privacy' }], async () => ++calls === 1 ? { code: 0 } : failure(), tasks => snapshots.push(structuredClone(tasks)));
    assert.equal(calls, 2);
    assert.equal(result.status, 'FAIL');
    assert.deepEqual(result.tasks.map(t => t.status), ['PASS', 'FAIL', 'NOT_RUN']);
    assert.doesNotMatch(JSON.stringify(snapshots), /private synthetic/);
  }
  const result = await executeRecheck([{ id: 'service' }, { id: 'privacy' }], async () => ({ code: 0 }));
  assert.equal(result.status, 'PASS');
});

test('installer materialization copies the installed app and finishes owned cleanup', async t => {
  const target = `${process.platform}-${process.arch}`;
  if (!['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64'].includes(target)) return t.skip('Unsupported test host');
  const root = mkdtempSync(path.join(os.tmpdir(), 'reader-recheck-contract-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const candidate = path.join(root, 'candidate'); mkdirSync(candidate);
  const targets = JSON.parse(readFileSync(new URL('./targets.json', import.meta.url)));
  const selected = targets.find(t => t.id === target);
  const installed = path.join(root, 'installed');
  const executable = process.platform === 'darwin' ? path.join(installed, 'Contents/MacOS/Reader') : path.join(installed, process.platform === 'win32' ? 'Reader.exe' : 'reader');
  mkdirSync(path.dirname(executable), { recursive: true }); writeFileSync(executable, 'synthetic installed executable');
  const calls = [];
  const adapter = async () => ({ executable, install: async () => { calls.push('install'); }, remove: async () => { calls.push('remove'); rmSync(installed, { recursive: true }); }, cleanup: async () => { calls.push('cleanup'); } });
  await materializeCandidate(source, candidate, target, adapter);
  assert.deepEqual(calls, ['install', 'remove', 'cleanup']);
  assert.equal(readFileSync(path.join(candidate, selected.executable), 'utf8'), 'synthetic installed executable');
  await assert.rejects(materializeCandidate(source, candidate, target, adapter));
  const redirected = path.join(root, 'redirected'); mkdirSync(redirected);
  const outside = path.join(root, 'outside'); mkdirSync(outside);
  const redirect = process.platform === 'darwin'
    ? path.dirname(path.join(redirected, selected.app)) : path.join(redirected, selected.app);
  symlinkSync(outside, redirect, process.platform === 'win32' ? 'junction' : 'dir');
  let installedOutside = false;
  await assert.rejects(materializeCandidate(source, redirected, target, async () => { installedOutside = true; return adapter(); }));
  assert.equal(installedOutside, false, 'Redirected output must be rejected before installation');
  assert.equal(existsSync(path.join(outside, 'Reader.app')), false);
  const failed = path.join(root, 'failed'); mkdirSync(failed);
  let owned;
  await assert.rejects(materializeCandidate(source, failed, target, async (_directory, workspace) => {
    owned = workspace;
    return { install: async () => { throw new Error('synthetic install failure'); }, cleanup: async () => { throw new Error('synthetic still mounted'); } };
  }));
  assert.ok(existsSync(owned), 'A failed cleanup must preserve its owned workspace');
  rmSync(owned, { recursive: true });
});

test('separate compile/QA workflows preserve encrypted-only checkpoint and qualified-only upload', () => {
  const compile = readFileSync(new URL('../.github/workflows/desktop-candidates.yml', import.meta.url), 'utf8');
  const qa = readFileSync(new URL('../.github/workflows/desktop-recheck.yml', import.meta.url), 'utf8');
  assert.ok(compile.indexOf('Build unsigned candidates without publishing') < compile.indexOf('Prepare checksums'));
  assert.ok(compile.indexOf('Prepare checksums') < compile.indexOf('Encrypt unqualified build checkpoint'));
  assert.ok(compile.indexOf('Encrypt unqualified build checkpoint') < compile.indexOf('Upload encrypted unqualified build checkpoint'));
  assert.doesNotMatch(compile, /Validate isolated packaged service|Upload privacy-checked candidate artifacts only/);
  assert.match(compile, /BUILD_OUTCOME: \$\{\{ steps\.compile\.outcome \}\}/);
  assert.match(compile, /retention-days: 3/);
  assert.match(compile, /unqualified-checkpoint-\$\{\{ github.run_attempt \}\}/);
  assert.match(qa, /workflow_run:/);
  assert.match(qa, /environment: desktop-checkpoints/);
  assert.match(qa, /candidate-\$\{\{ github.run_attempt \}\}/);
  assert.ok(qa.indexOf('Restore encrypted checkpoint without retaining its key') < qa.indexOf('Checkout immutable application source'));
  assert.ok(qa.indexOf('Restore encrypted checkpoint without retaining its key') < qa.indexOf('Install frozen QA dependencies'));
  assert.ok(qa.indexOf('Restore encrypted checkpoint without retaining its key') < qa.indexOf('Verify unchanged compilation inputs and selected QA contracts'));
  assert.ok(qa.indexOf('Restore encrypted checkpoint without retaining its key') < qa.indexOf('Execute complete native QA without compilation'));
  assert.ok(qa.indexOf('Execute complete native QA without compilation') < qa.indexOf('Audit final candidate files before upload'));
  assert.ok(qa.indexOf('Audit final candidate files before upload') < qa.indexOf('Upload privacy-checked candidate artifacts only'));
  assert.doesNotMatch(qa.slice(qa.indexOf('Upload privacy-checked candidate artifacts only'), qa.indexOf('Encrypt private recheck diagnostics')), /always\(\)|continue-on-error|UNQUALIFIED/);
});

test('the real replay CLI clears credentials before importing and executing its first installer adapter', async t => {
  const target = `${process.platform}-${process.arch}`;
  if (!['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64'].includes(target)) return t.skip('Unsupported native fixture host');
  const root = mkdtempSync(path.join(os.tmpdir(), 'reader-first-adapter-env-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), reader = path.join(source, 'apps/reader');
  mkdirSync(path.join(reader, 'scripts'), { recursive: true });
  mkdirSync(path.join(reader, 'node_modules'));
  writeFileSync(path.join(reader, 'package.json'), '{"version":"1.2.3"}');
  writeFileSync(path.join(reader, 'scripts/desktop-installer-target.mjs'), `
    import assert from 'node:assert/strict';
    import {execFileSync} from 'node:child_process';
    import {mkdirSync,writeFileSync,rmSync} from 'node:fs';
    import path from 'node:path';
    for(const key of ['GITHUB_TOKEN','GH_TOKEN','READER_CHECKPOINT_PRIVATE_KEY','GITHUB_ENV','GITHUB_PATH','BASH_ENV'])assert.equal(process.env[key],undefined);
    if(process.platform==='win32')assert.equal(process.env.PSModulePath,path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/Modules'));
    export function requireDisposableHost(){}
    export function verifiedInstallerArtifacts(){return {};}
    export async function createInstallerTarget(_directory,root){
      const app=path.join(root,'installed');
      const executable=process.platform==='darwin'?path.join(app,'Contents/MacOS/Reader'):path.join(app,process.platform==='win32'?'Reader.exe':'reader');
      return {executable,install:async()=>{
        execFileSync(process.execPath,['-e',\`const a=require('node:assert/strict');for(const key of ['GITHUB_TOKEN','GH_TOKEN','READER_CHECKPOINT_PRIVATE_KEY','GITHUB_ENV','GITHUB_PATH','BASH_ENV'])a.equal(process.env[key],undefined);if(process.platform==='win32')a.equal(process.env.PSModulePath,require('node:path').join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/Modules'));require('node:fs').writeFileSync(process.env.AUTHORED_ENV_PROOF,'adapter import and initial installer child clean');\`],{stdio:'ignore'});
        mkdirSync(path.dirname(executable),{recursive:true});writeFileSync(executable,'authored inert executable');
      },remove:async()=>rmSync(app,{recursive:true}),cleanup:async()=>{}};
    }
  `);
  const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'Authored Fixture');
  git('add', '.'); git('commit', '-m', 'authored adapter environment fixture');
  const sourceRef = git('rev-parse', 'HEAD').trim();
  const input = path.join(root, 'input'); mkdirSync(input);
  const platform = process.platform, arch = process.arch, stem = `Reader-1.2.3-${platform === 'darwin' ? 'mac' : platform === 'win32' ? 'win' : 'linux'}-${arch}-core`;
  const names = platform === 'darwin' ? [`${stem}.dmg`, `${stem}.zip`] : platform === 'win32' ? [`${stem}-setup.exe`, `${stem}-portable.exe`] : [`${stem}.AppImage`, `${stem}.deb`];
  names.push(`desktop-core-${platform}-${arch}${platform === 'darwin' ? '-mac' : platform === 'linux' ? '-linux' : ''}.yml`);
  const files = names.map(name => { const bytes = Buffer.from('authored inert installer '+name); writeFileSync(path.join(input,name),bytes); return { name,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex') }; });
  writeFileSync(path.join(input,'desktop-artifacts.json'),JSON.stringify({schemaVersion:1,version:'1.2.3',profile:'core',platform,arch,signing:'not-verified',artifacts:files}));
  writeFileSync(path.join(input,'SHA256SUMS'),files.map(f=>`${f.sha256}  ${f.name}\n`).join(''));
  const keys = generateKeyPairSync('rsa',{modulusLength:2048});
  const binding = {sourceRef,qaSourceRef:sourceRef,workflowSha:'a'.repeat(40),run:123,attempt:1,target,buildOutcome:'success',includeRuntime:false,enableUpdates:false};
  const encrypted=path.join(root,'encrypted'), sealed=await retainCandidate(input,encrypted,{binding,publicKey:keys.publicKey});
  const candidate=path.join(reader,'release/core',target);mkdirSync(path.dirname(candidate),{recursive:true});
  const expected={binding,receiptSha256:sealed.receiptSha256};
  await restoreCandidate(encrypted,candidate,{...expected,privateKey:keys.privateKey});
  const expectedFile=path.join(root,'expected.json');writeFileSync(expectedFile,JSON.stringify(expected));
  const proof=path.join(root,'env-proof');
  const replayEnvironment={...process.env,AUTHORED_ENV_PROOF:proof,GITHUB_TOKEN:'authored-read-token',GH_TOKEN:'authored-second-token',READER_CHECKPOINT_PRIVATE_KEY:'authored-key',GITHUB_ENV:path.join(root,'command-env'),GITHUB_PATH:path.join(root,'command-path'),BASH_ENV:path.join(root,'shell-init')};
  for(const key of Object.keys(replayEnvironment))if(key.toLowerCase()==='psmodulepath')delete replayEnvironment[key];
  replayEnvironment.PSModulePath='AUTHORED_WRONG_MODULE_PATH';
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('./recheck-candidate.mjs',import.meta.url)),'--source',source,'--expected',expectedFile,'--output',path.join(root,'result'),'--baseline-rebuild'],{encoding:'utf8',env:replayEnvironment});
  // The inert package deliberately cannot pass ASAR audit; the initial adapter
  // import/materialization must nevertheless have used the production clean env.
  assert.equal(result.status,1);
  assert.equal(readFileSync(proof,'utf8'),'adapter import and initial installer child clean');
  const saved=JSON.parse(readFileSync(path.join(root,'result/result.json')));
  assert.equal(saved.tasks[0].id,'materialize');assert.equal(saved.tasks[0].status,'PASS');
  assert.equal(saved.status,'FAIL');assert.equal(saved.qualification,'UNQUALIFIED');
});
