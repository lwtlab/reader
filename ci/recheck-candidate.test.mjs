import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeRecheck, materializeCandidate, recheckPlan } from './recheck-candidate.mjs';

const source = path.resolve('synthetic-source');
const opts = { source, sourceRef: 'a'.repeat(40), qaSource: path.resolve('synthetic-qa'), qaRef: 'b'.repeat(40), baseline: path.resolve('synthetic-baseline') };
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

test('checkpoint survives native QA failure without becoming a normal candidate upload', () => {
  const workflow = readFileSync(new URL('../.github/workflows/desktop-candidates.yml', import.meta.url), 'utf8');
  const names = [...workflow.matchAll(/^      - name: (.+)$/gm)].map(m => m[1]);
  const checkpoint = names.indexOf('Upload encrypted unqualified build checkpoint');
  assert.ok(names.indexOf('Build unsigned candidates without publishing') < names.indexOf('Prepare checksums'));
  assert.ok(names.indexOf('Prepare checksums') < names.indexOf('Encrypt unqualified build checkpoint'));
  assert.ok(checkpoint > names.indexOf('Encrypt unqualified build checkpoint'));
  assert.ok(checkpoint < names.indexOf('Validate isolated packaged service'));
  const retention = workflow.slice(workflow.indexOf('      - name: Encrypt unqualified'), workflow.indexOf('      - name: Audit packaged source maps'));
  assert.match(retention, /BUILD_OUTCOME: \$\{\{ steps\.compile\.outcome \}\}/);
  assert.match(retention, /retention-days: 3/);
  assert.match(retention, /compression-level: 0/);
  assert.match(retention, /if: steps\.checkpoint\.outcome == 'success'/);
  const final = workflow.slice(workflow.indexOf('      - name: Upload privacy-checked candidate artifacts only'), workflow.indexOf('      - name: Encrypt private build logs'));
  assert.doesNotMatch(final, /always\(\)|continue-on-error|UNQUALIFIED|checkpoint/);
});
