import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ATOMIC_PROBE, DIAGNOSTIC_SOURCE, applyDiagnosticEnvironment, diagnosticEnvironment, diagnosticPlan, executeDiagnosticCases, fixedApproval, placeDiagnosticCandidate } from './storage-control-diagnostic.mjs';

for (const spelling of ['SYSTEMROOT', 'SystemRoot', 'systemroot']) {
  test(`actual diagnostic environment caller normalizes ${spelling} after credential and channel removal`, () => {
    const input = { [spelling]: 'C:/Authored Windows', runner_temp: 'C:/Authored Temp',
      PSMODULEPATH: 'AUTHORED_STALE_MODULE_PATH', github_token: 'AUTHORED_SYNTHETIC_TOKEN',
      READER_CHECKPOINT_PRIVATE_KEY: 'AUTHORED_SYNTHETIC_KEY', GITHUB_OUTPUT: 'C:/authored-output-channel',
      ordinaryValue: 'retained' };
    const env = diagnosticEnvironment(input);
    assert.equal(env.SystemRoot, 'C:/Authored Windows'); assert.equal(env.RUNNER_TEMP, 'C:/Authored Temp');
    assert.equal(env.PSModulePath, path.join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules'));
    assert.equal(env.READER_INSTALLER_TEST_DISPOSABLE, '1'); assert.equal(env.ordinaryValue, 'retained');
    assert.equal(Object.keys(env).some(key => /token|private_key|github_output/i.test(key)), false);
    for (const name of ['SystemRoot', 'RUNNER_TEMP', 'PSModulePath']) assert.equal(Object.keys(env).filter(key => key.toLowerCase() === name.toLowerCase()).length, 1);
    assert.equal(path.join(env.SystemRoot, 'System32/whoami.exe').includes('whoami.exe'), true);
    assert.equal(input.PSMODULEPATH, 'AUTHORED_STALE_MODULE_PATH');
    const applied = applyDiagnosticEnvironment(input);
    assert.deepEqual(input, applied);
    assert.equal(input.SystemRoot, 'C:/Authored Windows'); assert.equal(input.RUNNER_TEMP, 'C:/Authored Temp');
    assert.equal(input.PSModulePath, env.PSModulePath);
    assert.equal(Object.keys(input).some(key => /token|private_key|github_output/i.test(key)), false);
  });
}
test('diagnostic environment refuses missing or conflicting Windows directory values', () => {
  assert.throws(() => diagnosticEnvironment({ RUNNER_TEMP: 'C:/authored' }), /diagnostic SystemRoot/);
  assert.throws(() => diagnosticEnvironment({ SYSTEMROOT: 'C:/one', SystemRoot: 'C:/two', RUNNER_TEMP: 'C:/authored' }), /ambiguous diagnostic SystemRoot/);
});
test('Windows native process.env spelling survives the exact diagnostic caller and child environment', { skip: process.platform !== 'win32' }, () => {
  const env = diagnosticEnvironment(process.env);
  assert.equal(env.SystemRoot, process.env.SystemRoot); assert.equal(env.RUNNER_TEMP, process.env.RUNNER_TEMP);
  const childEnv = { ...env }; delete childEnv.SystemRoot; childEnv.SYSTEMROOT = env.SystemRoot;
  const code = `const {applyDiagnosticEnvironment}=await import(${JSON.stringify(new URL('./storage-control-diagnostic.mjs', import.meta.url).href)});applyDiagnosticEnvironment();console.log(JSON.stringify({root:process.env.SystemRoot,temp:process.env.RUNNER_TEMP,modules:process.env.PSModulePath}))`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: childEnv });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { root: env.SystemRoot, temp: env.RUNNER_TEMP, modules: env.PSModulePath });
});

test('fixed original source and exact original qualified artifact cannot be replaced', () => {
  const value = fixedApproval();
  assert.equal(value.source_ref, DIAGNOSTIC_SOURCE);
  for (const field of ['source_ref', 'qa_source_ref', 'run_id', 'artifact_id', 'archive_digest']) {
    assert.throws(() => fixedApproval({ ...value, [field]: typeof value[field] === 'number' ? value[field] + 1 : 'replaced' }));
  }
});

test('first native command is unchanged original volume control; both launch paths retain original API assertions', () => {
  const plan = diagnosticPlan('C:/synthetic original source', 'C:/synthetic original candidate', 'C:/node.exe');
  assert.deepEqual(plan.map(p => p.id), ['original-controls-direct', 'original-controls-powershell', 'original-storage-direct', 'original-storage-powershell']);
  assert.deepEqual(plan[0].args, ['scripts/verify-desktop-storage-volume.mjs']);
  assert.equal(plan[1].command, 'pwsh');
  assert.deepEqual(JSON.parse(plan[1].env.READER_DIAGNOSTIC_ARGS), plan[0].args);
  assert.deepEqual(JSON.parse(plan[3].env.READER_DIAGNOSTIC_ARGS), plan[2].args);
  assert.ok(plan[2].args.includes('run-volume-qa'));
  assert.ok(plan[2].args.includes('smoke-desktop-storage.mjs'));
  assert.ok(plan[2].args.includes(DIAGNOSTIC_SOURCE));
  assert.ok(plan[2].args.includes('C:/synthetic original candidate'));
  assert.equal(plan.some(p => p.args.some(a => /skip|compile|publish/.test(a))), false);
});

test('Windows actual pwsh launcher roundtrips Node argv with spaces and Chinese text', { skip: process.platform !== 'win32' }, () => {
  const step = diagnosticPlan('C:/synthetic source 中文', 'C:/synthetic candidate 中文')[1];
  const expected = ['authored argument 中文 with spaces', 'C:\\synthetic path 中文\\fixture.json', '--authored=value with space'];
  const args = ['-e', 'console.log(JSON.stringify({args:process.argv.slice(1),modules:process.env.PSModulePath}))', '--', ...expected];
  const result = spawnSync(step.command, step.args, { encoding: 'utf8', env: { ...process.env,
    ...step.env, READER_DIAGNOSTIC_ARGS: JSON.stringify(args) } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), { args: expected,
    modules: path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules') });
});

test('verified original files enter the original production candidate path unchanged and cannot replace an existing target', t => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'reader-fixed-placement-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), input = path.join(root, 'input');
  mkdirSync(path.join(source, 'apps/reader'), { recursive: true });
  mkdirSync(path.join(input, 'candidate'), { recursive: true });
  const original = Buffer.from('AUTHORED ORIGINAL INSTALLER BYTES');
  writeFileSync(path.join(input, 'candidate/original-setup.exe'), original);
  const candidate = placeDiagnosticCandidate(source, input);
  assert.equal(candidate, path.join(source, 'apps/reader/release/core/win32-x64'));
  assert.deepEqual(readFileSync(path.join(candidate, 'original-setup.exe')), original);
  assert.throws(() => placeDiagnosticCandidate(source, input), /Refusing an existing application candidate/);
  assert.deepEqual(readFileSync(path.join(candidate, 'original-setup.exe')), original);
});

test('candidate placement refuses a redirected parent before moving original files', t => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'reader-fixed-redirect-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), input = path.join(root, 'input'), other = path.join(root, 'other');
  mkdirSync(path.join(source, 'apps/reader'), { recursive: true }); mkdirSync(other);
  mkdirSync(path.join(input, 'candidate'), { recursive: true });
  writeFileSync(path.join(input, 'candidate/original.bin'), 'AUTHORED ORIGINAL');
  symlinkSync(other, path.join(source, 'apps/reader/release'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => placeDiagnosticCandidate(source, input), /ancestors must not redirect/);
  assert.equal(readFileSync(path.join(input, 'candidate/original.bin'), 'utf8'), 'AUTHORED ORIGINAL');
});

test('Windows actual production volume CLI accepts the moved target and rejects the old outside path', { skip: process.platform !== 'win32' }, t => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'reader-fixed-volume-cli-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), input = path.join(root, 'input'), reader = path.join(source, 'apps/reader');
  mkdirSync(path.join(reader, 'scripts'), { recursive: true });
  writeFileSync(path.join(source, '.gitignore'), 'apps/reader/node_modules/\napps/reader/release/\n');
  writeFileSync(path.join(reader, 'package.json'), '{"name":"authored-cli-guard-fixture","version":"1.2.3"}');
  writeFileSync(path.join(reader, 'scripts/smoke-desktop-storage.mjs'), "console.log('AUTHORED_FIXED_ENTRY_EXECUTED');\n");
  const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Authored Diagnostic Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.autocrlf', 'false'); git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', path.join(source, '.git/unused-hooks'));
  git('add', '.'); git('commit', '-qm', 'Authored source ownership guard'); const sourceRef = git('rev-parse', 'HEAD');
  mkdirSync(path.join(reader, 'node_modules')); mkdirSync(path.join(input, 'candidate'), { recursive: true });
  writeFileSync(path.join(input, 'candidate/desktop-artifacts.json'), JSON.stringify({ schemaVersion: 1, version: '1.2.3', profile: 'core', platform: 'win32', arch: 'x64' }));
  const cli = fileURLToPath(new URL('./verify-qa-source.mjs', import.meta.url));
  const run = candidate => spawnSync(process.execPath, [cli, 'run-volume-qa', '--source', source, '--source-ref', sourceRef,
    '--entry', 'smoke-desktop-storage.mjs', '--candidate', candidate], { encoding: 'utf8' });
  const old = path.join(input, 'candidate'), moved = placeDiagnosticCandidate(source, input);
  // Recreate the old location with a valid manifest, so refusal tests ownership,
  // rather than merely detecting that rename removed the input directory.
  mkdirSync(old); writeFileSync(path.join(old, 'desktop-artifacts.json'), readFileSync(path.join(moved, 'desktop-artifacts.json')));
  const rejected = run(old); assert.notEqual(rejected.status, 0); assert.match(rejected.stderr, /direct application-owned core target/);
  const accepted = run(moved); assert.equal(accepted.status, 0, accepted.stderr); assert.match(accepted.stdout, /AUTHORED_FIXED_ENTRY_EXECUTED/);
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
});

test('independent probes continue after a red case and preserve its failure without qualification', async () => {
  const seen = [], snapshots = [];
  const plan = diagnosticPlan('/authored/source', '/authored/candidate');
  const result = await executeDiagnosticCases(plan, async step => {
    seen.push(step.id); return step.id === 'original-storage-direct' ? 1 : 0;
  }, cases => snapshots.push(structuredClone(cases)));
  assert.deepEqual(seen, plan.map(p => p.id));
  assert.equal(result.status, 'FAIL'); assert.equal(result.qualification, 'UNQUALIFIED');
  assert.equal(result.cases[2].status, 'FAIL'); assert.equal(result.cases[3].status, 'PASS');
  assert.equal(snapshots[0].every(c => c.status === 'NOT_RUN'), true);
  assert.deepEqual(Object.keys(result.cases[2]), ['id', 'status', 'code']);
});

test('authored real filesystem probe detects successful writes; this is not Windows ACL acceptance', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'reader-authored-atomic-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'config'); mkdirSync(directory);
  writeFileSync(path.join(directory, 'config.json'), 'original');
  const probe = path.join(root, 'probe.cjs'); writeFileSync(probe, ATOMIC_PROBE);
  const run = spawnSync(process.execPath, [probe, directory], { encoding: 'utf8' });
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { runtime: 'node', results: { overwrite: 'WRITE_SUCCEEDED', create: 'WRITE_SUCCEEDED', atomic: 'WRITE_SUCCEEDED' } });
  assert.equal(readFileSync(path.join(directory, 'config.json'), 'utf8'), 'atomic');
});

test('workflow is main-only, fixed, bounded and carries no checkpoint or publication credential', () => {
  const workflow = readFileSync(new URL('../.github/workflows/desktop-storage-control-diagnostic.yml', import.meta.url), 'utf8');
  assert.ok(workflow.includes("if: github.ref == 'refs/heads/main'"));
  assert.ok(workflow.includes('timeout-minutes: 15'));
  assert.ok(workflow.includes('outer: [bash, pwsh]'));
  assert.ok(workflow.includes('shell: ${{ matrix.outer }}'));
  assert.ok(workflow.includes('run . ../diagnostic-result'));
  assert.ok(workflow.includes(`ref: ${DIAGNOSTIC_SOURCE}`));
  assert.ok(workflow.includes('READER_CREDENTIAL_FREE_SOURCE'));
  assert.ok(workflow.includes('node ci/seal-log.mjs'));
  assert.equal(/CHECKPOINT_PRIVATE_KEY|SIGNING|contents: write|workflow_run:|inputs:/.test(workflow), false);
  assert.ok(workflow.indexOf('prepare diagnostic-input') < workflow.indexOf('Checkout fixed original application source'));
  assert.ok(workflow.includes('persist-credentials: false'));
  assert.equal(/path:.*private-build.log\s*$/m.test(workflow), false);
});
