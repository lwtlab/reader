import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, cpSync, readFileSync, writeFileSync, lstatSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { verifyQaSource, linkQaDependencies, verifyQaDependencies } from './verify-qa-source.mjs';
import { sourceProcessEnvironment } from './source-process-env.mjs';
export { sourceProcessEnvironment as nativeQaEnvironment } from './source-process-env.mjs';

const targets = JSON.parse(readFileSync(new URL('./targets.json', import.meta.url)));
const ci = fileURLToPath(new URL('.', import.meta.url));

/** The original post-build native gates, with their original per-step budgets. */
export function recheckPlan(target, { source, qaSource, sourceRef, qaRef, verifyUpgrade = true, baseline } = {}) {
  const t = targets.find(t => t.id === target);
  assert.ok(t, 'Unsupported native target');
  assert.ok(typeof verifyUpgrade === 'boolean');
  assert.ok(!verifyUpgrade || (baseline && path.isAbsolute(baseline)), 'Upgrade QA needs an explicit verified baseline');
  const reader = path.join(source, 'apps/reader');
  const candidate = path.join(reader, 'release/core', target);
  const entries = [];
  function add(id, minutes, command, args, env = {}) { entries.push({ id, timeoutMs: minutes * 60_000, command, args, env }); }
  const node = (id, minutes, args, env) => add(id, minutes, process.execPath, args, env);
  const privateScript = (id, minutes, name, args = [], display = false, env = {}) => {
    const command = ['scripts/' + name, ...args];
    if (display && t.platform === 'linux') add(id, minutes, 'bash', [path.join(ci, 'run-xvfb.sh'), process.execPath, ...command], env);
    else node(id, minutes, command, env);
  };
  const qa = [path.join(ci, 'verify-qa-source.mjs'), '--source', source, '--source-ref', sourceRef,
    ...(qaSource ? ['--qa-source', qaSource, '--qa-ref', qaRef] : [])];
  const fixedQa = (id, minutes, action, args, linuxWindow = false) => {
    const command = [qa[0], action, ...qa.slice(1), ...args];
    if (t.platform === 'linux' && linuxWindow) add(id, minutes, 'bash', [path.join(ci, 'run-xvfb.sh'), 'bash', path.join(ci, 'run-window-qa-linux.sh'), ...command.slice(2)]);
    else node(id, minutes, command);
  };
  node('audit', 5, [path.join(ci, 'audit-package.mjs'), path.join(candidate, t.app)]);
  privateScript('service', 5, 'smoke-desktop-package.mjs', [path.join(candidate, t.executable), path.join(candidate, t.resources)]);
  fixedQa('window', 5, 'run-window-qa', ['--candidate', candidate], true);
  privateScript('installer', 10, 'smoke-desktop-installers.mjs', [candidate], true);
  if (t.platform === 'win32') fixedQa('portable', 10, 'run-portable-qa', ['--candidate', candidate]);
  if (t.platform === 'linux') privateScript('portable', 10, 'smoke-desktop-portable.mjs', [candidate], true);
  if (verifyUpgrade) privateScript('upgrade', 10, 'smoke-desktop-installers.mjs', [baseline, candidate], true);
  privateScript('saved-speech', 5, 'smoke-desktop-saved-speech.mjs', [candidate]);
  for (const [id, entry] of [['storage', 'smoke-desktop-storage.mjs'], ['profile-storage', 'smoke-desktop-profile-storage.mjs']]) {
    fixedQa(id, 5, 'run-volume-qa', ['--entry', entry, '--candidate', candidate]);
  }
  for (const [id, entry] of [['read-access', 'smoke-desktop-read-access.mjs'], ['formats', 'smoke-desktop-formats.mjs'], ['corruption', 'smoke-desktop-corruption.mjs']]) {
    privateScript(id, 5, entry, [candidate]);
  }
  privateScript('offline', 12, 'smoke-desktop-offline.mjs', [candidate], true,
    { READER_TEST_NO_SANDBOX: t.platform === 'darwin' ? '1' : '0' });
  fixedQa('qa-clean', 5, 'check-clean', []);
  // A replay owns a new local receipt; never rewrite the original candidate's QA receipt.
  fixedQa('qa-provenance', 5, 'verify', []);
  node('privacy', 30, [path.join(ci, 'privacy-candidates.mjs'), candidate]);
  return entries;
}

/** A failed or timed-out stage stops the plan; unexecuted stages retain NOT_RUN. */
export async function executeRecheck(plan, execute, save = () => {}) {
  const tasks = plan.map(({ id }) => ({ id, status: 'NOT_RUN', durationMs: null }));
  save(tasks);
  for (let i = 0; i < plan.length; i++) {
    const started = Date.now();
    tasks[i].status = 'RUNNING'; save(tasks);
    let passed = false;
    try { passed = (await execute(plan[i])).code === 0; } catch { /* Fixed status only; private log owns details. */ }
    tasks[i].status = passed ? 'PASS' : 'FAIL';
    tasks[i].durationMs = Date.now() - started; save(tasks);
    if (!passed) break;
  }
  return { status: tasks.every(t => t.status === 'PASS') ? 'PASS' : 'FAIL', tasks };
}

/** Install the exact original installer, copy its app, then uninstall before QA. */
export async function materializeCandidate(source, candidate, target, adapter) {
  const t = targets.find(t => t.id === target);
  assert.ok(t && t.platform === process.platform && t.arch === process.arch, 'Recheck needs the original native host');
  candidate = realpathSync.native(candidate);
  const destination = path.join(candidate, t.app);
  const absent = filename => {
    try { lstatSync(filename); return false; }
    catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  };
  assert.ok(absent(destination), 'Refusing an existing unpacked application or link');
  const parent = path.dirname(destination);
  assert.ok(parent === candidate || absent(parent), 'Refusing an existing unpacked application parent or link');
  const root = mkdtempSync(path.join(os.tmpdir(), 'reader-recheck-install-'));
  let installed;
  try {
    installed = await adapter(candidate, root, t.platform, t.arch);
    await installed.install();
    const app = t.platform === 'darwin' ? path.resolve(path.dirname(installed.executable), '../..') : path.dirname(installed.executable);
    if (parent !== candidate) mkdirSync(parent);
    cpSync(app, destination, { recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: true, force: false });
    await installed.remove();
  } finally {
    // A cleanup failure is a failure; never erase a still-owned live mount/workspace.
    await installed?.cleanup();
    rmSync(root, { recursive: true });
  }
}

async function executePrivate(step, reader, log, env) {
  const command = process.platform === 'win32' && step.command === 'bash'
    ? path.join(process.env.ProgramFiles, 'Git/bin/bash.exe') : step.command;
  log.write(`\n--- ${step.id} ---\n`);
  const child = spawn(command, step.args, { cwd: reader, env: { ...sourceProcessEnvironment(env), ...step.env },
    detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
  let bytes = 0;
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    bytes += chunk.length;
    if (bytes <= 128 * 1024 * 1024) log.write(chunk);
  });
  let timedOut = false, spawnFailed = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 30_000 });
    else { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ } }
  }, step.timeoutMs);
  child.on('error', () => { spawnFailed = true; });
  const code = await new Promise(resolve => child.once('close', code => resolve(code)));
  clearTimeout(timer);
  log.write(`\nExit ${Number.isInteger(code) ? code : 'unknown'}, timeout ${timedOut}, spawn failure ${spawnFailed}\n`);
  return { code: timedOut || spawnFailed || bytes > 128 * 1024 * 1024 ? 1 : code };
}

async function main() {
  const { values } = parseArgs({ options: { source: { type: 'string' }, 'qa-source': { type: 'string' },
    'qa-ref': { type: 'string' }, expected: { type: 'string' }, output: { type: 'string' },
    baseline: { type: 'string' }, 'baseline-archive': { type: 'string' }, 'baseline-config': { type: 'string' },
    'defer-privacy': { type: 'boolean', default: false }, 'baseline-rebuild': { type: 'boolean', default: false } } });
  assert.ok(values.source && values.expected && values.output, 'Use --source --expected --output [--qa-source --qa-ref] [--baseline | --baseline-rebuild]');
  const source = realpathSync.native(path.resolve(values.source));
  const expected = JSON.parse(readFileSync(values.expected));
  const { binding } = expected;
  if (values['defer-privacy'] || values['baseline-config']) {
    assert.equal(process.env.READER_CLOUD_RECHECK, '1'); assert.equal(process.env.GITHUB_ACTIONS, 'true');
  }
  if (Object.hasOwn(binding, 'verifyUpgrade')) assert.equal(!values['baseline-rebuild'], binding.verifyUpgrade, 'Checkpoint upgrade policy cannot be downgraded');
  assert.equal(Boolean(values.baseline), !values['baseline-rebuild'], 'Select a verified upgrade baseline or explicit baseline rebuild');
  assert.equal(Boolean(values['baseline-archive']), !values['baseline-rebuild'], 'Upgrade QA requires the original approved ZIP');
  const options = { source, sourceRef: binding.sourceRef, qaSource: values['qa-source'] && realpathSync.native(path.resolve(values['qa-source'])), qaRef: values['qa-ref'] };
  const verifiedSource = verifyQaSource(options);
  const t = targets.find(t => t.id === binding.target);
  assert.ok(t && t.platform === process.platform && t.arch === process.arch, 'Candidate needs its original native host');
  const candidate = path.join(source, 'apps/reader/release/core', t.id);
  const actualCandidate = realpathSync.native(candidate);
  assert.equal(process.platform === 'win32' ? actualCandidate.toLowerCase() : actualCandidate,
    process.platform === 'win32' ? candidate.toLowerCase() : candidate,
    'Restored candidate ancestors must not redirect outside the application');
  // The external expected receipt digest must come from the separately verified Actions artifact.
  const { verifyRestoredCandidate } = await import('./retain-candidate.mjs');
  await verifyRestoredCandidate(candidate, expected);
  const reader = path.join(source, 'apps/reader');
  if (!values['baseline-rebuild']) {
    const approved = JSON.parse(readFileSync(values['baseline-config'] || new URL('./upgrade-baselines.json', import.meta.url)));
    const { verifyCandidateOnline } = await import('./verify-portable-baseline.mjs');
    await verifyCandidateOnline(t.id, approved);
    const { verifyRecheckBaseline } = await import('./verify-recheck-baseline.mjs');
    await verifyRecheckBaseline(values['baseline-archive'], values.baseline, approved[t.id]);
  }
  // Online baseline checks are complete. Clear credentials before importing any
  // application module: its installer adapter also spawns native processes.
  const safeEnvironment = sourceProcessEnvironment(process.env);
  for (const name of Object.keys(process.env)) if (!Object.hasOwn(safeEnvironment, name)) delete process.env[name];
  if (process.platform === 'win32') process.env.PSModulePath = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules');
  const module = await import(pathToFileURL(path.join(reader, 'scripts/desktop-installer-target.mjs')));
  module.requireDisposableHost(process.platform);
  module.verifiedInstallerArtifacts(candidate, t.platform, t.arch);
  if (values['defer-privacy']) verifyQaDependencies(options);
  else linkQaDependencies(options);
  const output = path.resolve(values.output);
  mkdirSync(output, { mode: 0o700 });
  const log = createWriteStream(path.join(output, 'private-qa.log'), { flags: 'wx', mode: 0o600 });
  const result = { schemaVersion: 1, kind: 'reader-local-candidate-recheck', qualification: 'UNQUALIFIED',
    binding, retentionSha256: expected.receiptSha256, qaSourceRef: options.qaRef || binding.sourceRef,
    changedQaPaths: verifiedSource.changedPaths,
    verifyUpgrade: !values['baseline-rebuild'], status: 'FAIL', tasks: [] };
  const save = tasks => { result.tasks = tasks; writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 }); };
  const plan = recheckPlan(t.id, { ...options, verifyUpgrade: result.verifyUpgrade, baseline: values.baseline && realpathSync.native(values.baseline) })
    .filter(step => !values['defer-privacy'] || step.id !== 'privacy');
  result.tasks = [{ id: 'materialize', status: 'RUNNING', durationMs: null },
    ...plan.map(({ id }) => ({ id, status: 'NOT_RUN', durationMs: null }))];
  save(result.tasks);
  const materializeStarted = Date.now();
  let materialized = false;
  try {
    // Installer extraction is deliberately an actual install with the existing host ownership guards.
    await materializeCandidate(source, candidate, t.id, module.createInstallerTarget);
    materialized = true;
    const materializeTask = { id: 'materialize', status: 'PASS', durationMs: Date.now() - materializeStarted };
    const executed = await executeRecheck(plan, step => executePrivate(step, reader, log, {
      ...process.env, READER_INSTALLER_TEST_DISPOSABLE: '1', READER_PRIVACY_TOOLS: reader,
      ...(process.platform === 'win32' ? { PSModulePath: path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules') } : {}),
    }), tasks => save([materializeTask, ...tasks]));
    Object.assign(result, executed);
    result.tasks = [materializeTask, ...executed.tasks];
    module.verifiedInstallerArtifacts(candidate, t.platform, t.arch);
    await verifyRestoredCandidate(candidate, expected);
    if (values['defer-privacy'] && result.status === 'PASS') {
      result.phase = 'PRE_PRIVACY_COMPLETE';
      result.execution = { repository: process.env.GITHUB_REPOSITORY, workflowSha: process.env.GITHUB_SHA,
        run: Number(process.env.GITHUB_RUN_ID), attempt: Number(process.env.GITHUB_RUN_ATTEMPT) };
    }
  } catch (error) {
    result.status = 'FAIL';
    if (!materialized) result.tasks[0] = { id: 'materialize', status: 'FAIL', durationMs: Date.now() - materializeStarted };
    log.write(`\nRecheck failed: ${error.stack ?? error.message}\n`);
    throw error;
  } finally {
    save(result.tasks);
    await new Promise(resolve => log.end(resolve));
  }
  console.log(`Local native recheck ${result.status}; ${result.tasks.filter(t => t.status === 'PASS').length}/${result.tasks.length} tasks; release qualification remains UNQUALIFIED`);
  process.exitCode = result.status === 'PASS' ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { console.error('Native recheck failed; inspect the private local result/log. No build or publication occurred.'); process.exitCode = 1; });
}
