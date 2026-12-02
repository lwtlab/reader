import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = import.meta.dirname;
const SELF = fileURLToPath(import.meta.url);
export const PREPARATION_TOOLS = Object.freeze({ node: '24.22.0', playwright: '1.61.1', postgres: 'postgres:17.7-bookworm', os: '24.04', arch: 'x64' });
export const SYSTEM_PACKAGES = Object.freeze(JSON.parse(readFileSync(new URL('./full-preparation-system-packages.json', import.meta.url))));
assert.deepEqual(SYSTEM_PACKAGES, ['ffmpeg', 'build-essential', 'pkg-config', 'libssl-dev']);
const CODES = new Set(['ARGUMENTS', 'ENVIRONMENT', 'HOST', 'APT_PLAN', 'APT_INSTALL', 'APT_STATE', 'DOCKER_PULL', 'DOCKER_IDENTITY', 'PLAYWRIGHT_IDENTITY', 'BROWSER_DEPS_PROBE', 'BROWSER_DEPS_INSTALL', 'BROWSER_DEPS_CONFIRM', 'BROWSER_DOWNLOAD', 'CHROME_INSTALL', 'BROWSER_LAUNCH', 'BROWSER_PLAN', 'PRIVATE_LOG', 'CONTRACT']);
const HASH = /^[a-f0-9]{64}$/;
const APT_KEY = /^reader-public-apt-v1-amd64-[a-f0-9]{64}$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
class PreparationError extends Error {
  constructor(code, receipt, cause) { super('Public Full preparation failed', { cause }); assert(CODES.has(code)); this.code = code; this.receipt = receipt; }
}
function guard(code, operation) {
  try { return operation(); } catch (error) { if (error instanceof PreparationError) throw error; throw new PreparationError(code, undefined, error); }
}
function regular(file) { const stat = lstatSync(file); assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1); return stat; }
function json(file) { regular(file); return JSON.parse(readFileSync(file)); }
function put(file, value) { assert(path.isAbsolute(file)); writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); }
function policy() { return digest(Buffer.concat(['reader-full-preparation.mjs', 'full-preparation-system-packages.json', 'full-preparation-tools/package.json', 'full-preparation-tools/package-lock.json'].map(name => readFileSync(path.join(HERE, name))))); }
export function currentHost() {
  if (process.platform !== 'linux') return { platform: process.platform, arch: process.arch, node: process.versions.node, os: process.platform, version: 'unsupported' };
  const values = Object.fromEntries(readFileSync('/etc/os-release', 'utf8').split('\n').filter(line => /^[A-Z_]+=/.test(line)).map(line => { const index = line.indexOf('='); return [line.slice(0, index), line.slice(index + 1).replace(/^"|"$/g, '')]; }));
  return { platform: process.platform, arch: process.arch, node: process.versions.node, os: values.ID, version: values.VERSION_ID };
}
function validateHost(host) { assert.deepEqual(host, { platform: 'linux', arch: PREPARATION_TOOLS.arch, node: PREPARATION_TOOLS.node, os: 'ubuntu', version: PREPARATION_TOOLS.os }); return host; }
function validateJob(env) {
  assert.equal(env.GITHUB_REPOSITORY, 'lwtlab/reader'); assert.match(env.GITHUB_SHA ?? '', /^[a-f0-9]{40}$/);
  for (const key of ['GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']) assert.match(env[key] ?? '', /^[1-9][0-9]*$/);
  assert.match(env.GITHUB_JOB ?? '', /^[A-Za-z0-9_-]{1,100}$/); assert(env.RUNNER_TEMP && path.isAbsolute(env.RUNNER_TEMP));
}
const diagnosticAttempts = new WeakSet();
/** Original exception details never cross the protected private-log boundary. */
function retainPrivateFailure(error, env, mode) {
  if (diagnosticAttempts.has(error)) return;
  diagnosticAttempts.add(error);
  // An invalid environment must not choose a destination for raw diagnostic bytes.
  try { validateJob(env); } catch { return; }
  try {
    const temp = realpathSync(env.RUNNER_TEMP);
    assert.equal(temp, path.resolve(env.RUNNER_TEMP)); assert(lstatSync(temp).isDirectory());
    const file = path.join(temp, 'reader-private-build.log');
    const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      assert(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600);
      if (process.getuid) assert.equal(stat.uid, process.getuid());
      const chain = [], seen = new Set();
      for (let current = error; current !== undefined && current !== null && chain.length < 8 && !seen.has(current);) {
        seen.add(current); const detail = {};
        for (const field of ['name', 'message', 'stack', 'code', 'status', 'signal', 'stdout', 'stderr']) {
          try { const value = current[field]; if (value !== undefined) detail[field] = (typeof value === 'number' || typeof value === 'boolean' || value === null) ? value : String(value).slice(0, 8192); } catch { detail[field] = '[unreadable]'; }
        }
        if (Object.keys(detail).length === 0) detail.message = String(current).slice(0, 8192);
        chain.push(detail); try { current = current.cause; } catch { break; }
      }
      appendFileSync(fd, '\n--- public-full-preparation failure ---\n' + JSON.stringify({ mode, failureCode: error.code, stages: error.receipt?.stages, chain }) + '\n');
    } finally { closeSync(fd); }
  } catch (failure) {
    // Preserve the primary failure; diagnostics refusal is a separate failed operation.
    error.diagnosticError = new PreparationError('PRIVATE_LOG', undefined, failure);
  }
}
function toolEnvironment(env) {
  const result = { ...env, CI: '1', LC_ALL: 'C', DEBIAN_FRONTEND: 'noninteractive' };
  for (const key of Object.keys(result)) if (/TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_SOURCE|^AWS_|^S3_/i.test(key)) delete result[key];
  return result;
}
/** Raw process output belongs only in the existing private-step encrypted log. */
export function runPublicTool(program, args, options = {}) {
  const value = spawnSync(program, args, { env: options.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30 * 60_000, maxBuffer: 32 * 1024 * 1024 });
  if (value.stdout) process.stdout.write(value.stdout);
  if (value.stderr) process.stderr.write(value.stderr);
  return { status: value.status, signal: value.signal ?? null, stdout: value.stdout ?? '', stderr: value.stderr ?? '', errored: !!value.error, error: value.error };
}
const SIGNALS = new Set(Object.keys(osConstants.signals));
function verifyToolResult(result, row, accepted) {
  const validStatus = result.status === null || Number.isSafeInteger(result.status);
  const validSignal = result.signal === null || SIGNALS.has(result.signal);
  if (validStatus) row.exitCode = result.status;
  if (validSignal) row.signal = result.signal;
  if (!validStatus || !validSignal || result.error || result.errored || result.signal || !accepted.includes(result.status)) {
    const error = new Error('Public preparation subprocess failed', { cause: result.error });
    Object.assign(error, { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr });
    throw error;
  }
  return result;
}
function recorder(mode, { env = process.env, host = currentHost(), run = runPublicTool, now = () => performance.now() } = {}) {
  guard('HOST', () => validateHost(host));
  guard('ENVIRONMENT', () => validateJob(env));
  const receipt = { schemaVersion: 1, kind: 'reader-public-full-preparation', mode, status: 'RUNNING', policySha256: policy(), binding: planningBinding(env), host, stages: [] };
  const started = now();
  const stage = async (name, code, operation) => {
    const before = now(), row = { stage: name, status: 'RUNNING', durationMs: 0 };
    receipt.stages.push(row);
    try { const value = await operation(row); row.status = row.status === 'RUNNING' ? 'PASS' : row.status; return value; }
    catch (error) { row.status = 'FAIL'; throw new PreparationError(code, receipt, error); }
    finally { row.durationMs = Math.round(Math.max(0, now() - before)); }
  };
  const invoke = async (name, code, program, args, { accepted = [0] } = {}) => stage(name, code, async row => {
    const result = await run(program, args, { env: toolEnvironment(env) });
    return verifyToolResult(result, row, accepted);
  });
  const finish = () => { assert.equal(receipt.policySha256, policy()); receipt.status = 'PASS'; receipt.durationMs = Math.round(Math.max(0, now() - started)); return receipt; };
  const fail = error => { const code = error instanceof PreparationError ? error.code : 'CONTRACT'; receipt.status = 'FAIL'; receipt.failureCode = code; receipt.durationMs = Math.round(Math.max(0, now() - started)); const failure = new PreparationError(code, receipt, error); retainPrivateFailure(failure, env, mode); throw failure; };
  return { env, run, receipt, stage, invoke, finish, fail };
}
async function aptModule() { return import('./apt-tools-cache.mjs'); }

/** Read-only observation; existing indexes do not prove fresh installation readiness. */
export async function diagnosePreparation(options = {}) {
  const c = recorder('probe', options);
  try {
    const apt = await c.invoke('apt-version', 'HOST', '/usr/bin/apt-get', ['--version']);
    c.receipt.aptVersion = guard('HOST', () => { const match = apt.stdout.match(/^apt ([0-9]+\.[0-9]+(?:\.[0-9]+)?)\b/); assert(match); return match[1]; });
    const simulation = await c.invoke('system-package-simulation', 'APT_PLAN', '/usr/bin/apt-get', ['install', '-s', '--no-install-recommends', ...SYSTEM_PACKAGES]);
    c.receipt.proposedPackageChanges = simulation.stdout.split('\n').filter(line => line.startsWith('Inst ')).length;
    c.receipt.freshIndexesVerified = false;
    return c.finish();
  } catch (error) { return c.fail(error); }
}

/** The uncached comparison still uses the one authoritative APT plan/install verifier. */
export async function prepareSystem({ state, cacheDir, apt, ...options }) {
  const c = recorder('system', options);
  try {
    guard('ARGUMENTS', () => { assert(path.isAbsolute(state) && path.isAbsolute(cacheDir)); owned(cacheDir, c.env, true); });
    apt ??= await aptModule();
    const plan = await c.stage('system-apt-plan', 'APT_PLAN', () => apt.planAptTools({ state, packages: [...SYSTEM_PACKAGES], env: c.env }));
    assert.equal(plan.status, 'PASS');
    const installed = await c.stage('system-apt-install', 'APT_INSTALL', () => apt.installAptTools({ state, cacheDir, env: c.env }));
    assert.equal(installed.status, 'PASS');
    guard('APT_INSTALL', () => { assert.match(installed.key, APT_KEY); for (const timings of [plan.timings, installed.timings]) for (const [name, value] of Object.entries(timings)) { assert(/^[a-z][A-Za-z]*Ms$/.test(name)); assert(Number.isSafeInteger(value) && value >= 0); } });
    c.receipt.apt = { key: installed.key, planTimings: plan.timings, installTimings: installed.timings };
    await dockerSteps(c);
    return c.finish();
  } catch (error) { return c.fail(error); }
}
async function dockerSteps(c) {
  await c.invoke('docker-pull', 'DOCKER_PULL', 'docker', ['--host', 'unix:///var/run/docker.sock', 'pull', PREPARATION_TOOLS.postgres]);
  const inspect = await c.invoke('docker-image-identity', 'DOCKER_IDENTITY', 'docker', ['--host', 'unix:///var/run/docker.sock', 'image', 'inspect', PREPARATION_TOOLS.postgres]);
  c.receipt.postgresImage = guard('DOCKER_IDENTITY', () => {
    const values = JSON.parse(inspect.stdout); assert(Array.isArray(values) && values.length === 1); const value = values[0];
    assert.match(value.Id, /^sha256:[a-f0-9]{64}$/); assert.equal(value.Os, 'linux'); assert.equal(value.Architecture, 'amd64'); assert(value.RepoTags.includes(PREPARATION_TOOLS.postgres));
    return value.Id;
  });
}
export async function prepareDocker(options = {}) {
  const c = recorder('docker', options);
  try { await dockerSteps(c); return c.finish(); } catch (error) { return c.fail(error); }
}

export function parseDependencyProbe(result) {
  assert(!result.errored && !result.signal && !result.stderr.trim());
  const text = result.stdout.trim();
  if (result.status === 0) { assert.equal(text, 'All system dependencies are installed.'); return { status: 'PRESENT', missing: [] }; }
  assert.equal(result.status, 1);
  const lines = text.split(/\r?\n/), match = lines.shift()?.match(/^Missing system dependencies \(([1-9][0-9]*)\):$/);
  assert(match && lines.length === Number(match[1]) && lines.length <= 500);
  const missing = lines.map(line => { assert(/^  [a-z0-9][a-z0-9+.-]*(?::[a-z0-9][a-z0-9-]*)?$/.test(line)); return line.slice(2); });
  assert.equal(new Set(missing).size, missing.length); assert.deepEqual([...missing].sort(), missing);
  return { status: 'MISSING', missing };
}

/** Frozen-lock dependencies may share pnpm's package-store inode; owned state may not. */
function readInstalledDependency(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd); assert(before.isFile() && before.nlink >= 1);
    const bytes = readFileSync(fd), after = fstatSync(fd);
    for (const field of ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs']) assert.equal(after[field], before[field]);
    assert.equal(bytes.length, before.size); return bytes;
  } finally { closeSync(fd); }
}
export function resolvePlaywright(directory) {
  assert(path.isAbsolute(directory)); regular(path.join(directory, 'package.json'));
  const require = createRequire(path.join(directory, 'package.json'));
  const packageFile = require.resolve('playwright/package.json'), meta = JSON.parse(readInstalledDependency(packageFile));
  assert.equal(meta.version, PREPARATION_TOOLS.playwright);
  const inner = createRequire(packageFile), coreFile = inner.resolve('playwright-core/package.json');
  assert.equal(JSON.parse(readInstalledDependency(coreFile)).version, PREPARATION_TOOLS.playwright);
  const cli = path.join(path.dirname(packageFile), 'cli.js'); readInstalledDependency(cli);
  const browsers = path.join(path.dirname(coreFile), 'browsers.json'), browserPolicy = readInstalledDependency(browsers);
  const api = require('playwright');
  return { cli, api, version: meta.version, browserPolicySha256: digest(browserPolicy) };
}
export async function launchBrowsers(api) {
  const versions = {};
  for (const name of ['chromium', 'firefox', 'webkit', 'chrome']) {
    const browser = await api[name === 'chrome' ? 'chromium' : name].launch({ headless: true, timeout: 15000,
      ...(name === 'chrome' ? { channel: 'chrome' } : {}),
      ...(['chromium', 'chrome'].includes(name) ? { args: ['--disable-updater-scheduler', '--no-sandbox', '--disable-dev-shm-usage'] } : {}) });
    try { const version = browser.version(); assert(/^[0-9]+(?:\.[0-9]+){0,4}(?:[a-z][a-z0-9]*)?$/.test(version)); versions[name] = version; }
    finally { await browser.close(); }
  }
  return versions;
}
function owned(directory, env, create = false) {
  const temp = realpathSync(env.RUNNER_TEMP), resolved = path.resolve(directory);
  assert(resolved.startsWith(temp + path.sep) && !/[\r\n]/.test(resolved));
  assert.equal(realpathSync(path.dirname(resolved)), path.dirname(resolved));
  if (create) mkdirSync(resolved, { mode: 0o700 });
  const stat = lstatSync(resolved); assert(stat.isDirectory() && !stat.isSymbolicLink());
  assert.equal(realpathSync(resolved), resolved); return resolved;
}
const planningBinding = env => ({ repository: env.GITHUB_REPOSITORY, workflow: env.GITHUB_SHA, run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, job: env.GITHUB_JOB });
const packageName = /^[a-z0-9][a-z0-9+.-]*(?::[a-z0-9][a-z0-9-]*)?$/;
/** Used solely by the owned planning shim. No package install or global PATH change. */
export function runBrowserAptShim(args, { env = process.env, run = spawnSync, stdout = value => process.stdout.write(value), stderr = value => process.stderr.write(value) } = {}) {
  try {
    validateJob(env); const state = owned(env.READER_BROWSER_APT_PLAN_STATE, env);
    const context = json(path.join(state, 'context.json'));
    assert.equal(context.kind, 'reader-browser-apt-plan-context'); assert.equal(context.nonce, env.READER_BROWSER_APT_PLAN_NONCE);
    assert.match(context.nonce, /^[a-f0-9-]{36}$/); assert.equal(context.policySha256, policy());
    assert.deepEqual(context.binding, planningBinding(env));
    assert.deepEqual(args.slice(0, 3), ['install', '-s', '--no-install-recommends']);
    const packages = args.slice(3); assert(packages.length > 0 && packages.length <= 128 && packages.every(name => packageName.test(name)) && new Set(packages).size === packages.length);
    const captureFile = path.join(state, 'apt-capture.json'); assert(!existsSync(captureFile));
    const result = run('/usr/bin/apt-get', args, { env: toolEnvironment(env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, maxBuffer: 8 * 1024 * 1024 });
    // Ordinary APT failures are transparently forwarded; transport failures retain their native cause.
    verifyToolResult(result, {}, Number.isSafeInteger(result.status) ? [result.status] : []);
    const output = String(result.stdout ?? ''), errors = String(result.stderr ?? '');
    put(captureFile, { schemaVersion: 1, kind: 'reader-browser-apt-plan-capture', nonce: context.nonce, args, packages,
      simulation: { exitCode: result.status, stdout: output, stderr: errors } });
    stdout(output); stderr(errors); return result.status;
  } catch (error) { retainPrivateFailure(new PreparationError('BROWSER_PLAN', undefined, error), env, 'browser-plan'); stderr('Browser APT planning contract rejected.\n'); return 1; }
}
async function captureBrowserPlan(c, pw, state) {
  state = guard('BROWSER_PLAN', () => owned(state, c.env, true));
  const nonce = randomUUID(), bin = path.join(state, 'bin'); mkdirSync(bin, { mode: 0o700 });
  const context = { schemaVersion: 1, kind: 'reader-browser-apt-plan-context', binding: planningBinding(c.env), policySha256: policy(), browserPolicySha256: pw.browserPolicySha256, nonce };
  put(path.join(state, 'context.json'), context);
  const module = path.join(bin, 'apt-get.mjs'), shim = path.join(bin, 'apt-get');
  writeFileSync(module, `import {runBrowserAptShim} from ${JSON.stringify(pathToFileURL(SELF).href)};\nprocess.exitCode=runBrowserAptShim(process.argv.slice(2));\n`, { flag: 'wx', mode: 0o555 });
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(shim, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(module)} "$@"\n`, { flag: 'wx', mode: 0o555 });
  chmodSync(module, 0o555); chmodSync(shim, 0o555);
  let result;
  await c.stage('browser-system-deps-plan', 'BROWSER_PLAN', async row => {
    result = await c.run(process.execPath, [pw.cli, 'install-deps', '--dry-run', 'chromium', 'firefox', 'webkit', 'chrome'], {
      env: { ...toolEnvironment(c.env), PATH: bin + path.delimiter + c.env.PATH,
        READER_BROWSER_APT_PLAN_STATE: state, READER_BROWSER_APT_PLAN_NONCE: nonce } });
    verifyToolResult(result, row, [0, 1]);
  });
  return guard('BROWSER_PLAN', () => {
    const capture = json(path.join(state, 'apt-capture.json'));
    assert.equal(capture.schemaVersion, 1); assert.equal(capture.kind, 'reader-browser-apt-plan-capture'); assert.equal(capture.nonce, nonce);
    assert.deepEqual(capture.args, ['install', '-s', '--no-install-recommends', ...capture.packages]);
    assert(capture.packages.length > 0 && capture.packages.length <= 128 && capture.packages.every(name => packageName.test(name)) && new Set(capture.packages).size === capture.packages.length);
    assert.equal(capture.simulation.exitCode, 0); assert.equal(capture.simulation.stderr.trim(), '');
    const planned = parseDependencyProbe(result), installed = capture.simulation.stdout.split(/\r?\n/).flatMap(line => { const match = line.match(/^Inst (\S+) /); return match ? [match[1]] : []; });
    assert(installed.every(name => packageName.test(name)));
    assert.deepEqual([...new Set(installed)].sort(), planned.missing);
    const packages = [...capture.packages].sort();
    put(path.join(state, 'required-packages.json'), packages);
    const plan = { schemaVersion: 1, kind: 'reader-browser-apt-plan', status: planned.status === 'PRESENT' ? 'READY' : 'NEEDS_INSTALL',
      binding: context.binding, policySha256: context.policySha256, browserPolicySha256: pw.browserPolicySha256,
      packages, noInstallRecommends: true, missingCount: planned.missing.length };
    put(path.join(state, 'browser-plan.json'), plan); return plan;
  });
}
async function browserIdentity(c, playwrightRoot, aptState, apt, base) {
  const state = await c.stage('browser-apt-state', 'APT_STATE', () => apt.verifyFreshAptState(aptState, { env: c.env }));
  guard('APT_STATE', () => { assert.equal(state.status, 'PASS'); assert.equal(state.phase, 'installed'); assert.match(state.key, APT_KEY); assert.equal(state.profileKey, apt.aptRequestProfileKey(state.packages, !base)); if (base) assert.deepEqual(state.packages, SYSTEM_PACKAGES); });
  const pw = await c.stage('browser-playwright-identity', 'PLAYWRIGHT_IDENTITY', () => c.resolve(playwrightRoot));
  guard('PLAYWRIGHT_IDENTITY', () => { assert.equal(pw.version, PREPARATION_TOOLS.playwright); assert.match(pw.browserPolicySha256, HASH); assert(path.isAbsolute(pw.cli)); });
  c.receipt.playwright = { version: pw.version, browserPolicySha256: pw.browserPolicySha256 }; c.receipt.aptKey = state.key;
  return { state, pw };
}
export async function planBrowserDependencies({ playwrightRoot, aptState, state, apt, playwrightResolver = resolvePlaywright, ...options }) {
  const c = recorder('browser-plan', options); c.resolve = playwrightResolver;
  try {
    apt ??= await aptModule(); const { pw } = await browserIdentity(c, playwrightRoot, aptState, apt, true);
    const plan = await captureBrowserPlan(c, pw, state);
    c.receipt.planStatus = plan.status; c.receipt.requiredPackageCount = plan.packages.length; c.receipt.missingCount = plan.missingCount;
    return c.finish();
  } catch (error) { return c.fail(error); }
}
export async function prepareBrowsers({ playwrightRoot, aptState, systemDepsReady = false, apt, playwrightResolver = resolvePlaywright, launch = launchBrowsers, ...options }) {
  const c = recorder('browsers', options); c.resolve = playwrightResolver;
  try {
    apt ??= await aptModule(); const { state, pw } = await browserIdentity(c, playwrightRoot, aptState, apt, !systemDepsReady);
    const probe = async (name, code) => {
      const result = await c.invoke(name, code, process.execPath, [pw.cli, 'install-deps', '--dry-run', 'chromium', 'firefox', 'webkit', 'chrome'], { accepted: [0, 1] });
      return guard(code, () => parseDependencyProbe(result));
    };
    if (systemDepsReady) {
      const plan = await captureBrowserPlan(c, pw, path.join(c.env.RUNNER_TEMP, 'reader-browser-verify-' + randomUUID()));
      guard('APT_STATE', () => assert.deepEqual(plan.packages, [...state.packages].sort()));
      guard('BROWSER_DEPS_CONFIRM', () => assert.equal(plan.status, 'READY'));
      c.receipt.systemDependencies = { status: 'PREPARED_VERIFIED', missingCount: 0 };
    } else {
      const initial = await probe('browser-system-deps-probe', 'BROWSER_DEPS_PROBE');
      if (initial.status === 'MISSING') {
        c.receipt.systemDependencies = { status: 'INSTALLED', missingCount: initial.missing.length };
        await c.invoke('browser-system-deps-install', 'BROWSER_DEPS_INSTALL', process.execPath, [pw.cli, 'install-deps', 'chromium', 'firefox', 'webkit', 'chrome']);
        const confirmed = await probe('browser-system-deps-confirm', 'BROWSER_DEPS_CONFIRM');
        guard('BROWSER_DEPS_CONFIRM', () => assert.equal(confirmed.status, 'PRESENT'));
      } else c.receipt.systemDependencies = { status: 'REUSED_VERIFIED', missingCount: 0 };
    }
    await c.invoke('browser-download', 'BROWSER_DOWNLOAD', process.execPath, [pw.cli, 'install', 'chromium', 'firefox', 'webkit']);
    await c.invoke('chrome-stable-install', 'CHROME_INSTALL', process.execPath, [pw.cli, 'install', 'chrome']);
    c.receipt.browserVersions = await c.stage('browser-launch-verification', 'BROWSER_LAUNCH', () => launch(pw.api));
    guard('BROWSER_LAUNCH', () => { assert.deepEqual(Object.keys(c.receipt.browserVersions), ['chromium', 'firefox', 'webkit', 'chrome']); for (const version of Object.values(c.receipt.browserVersions)) assert(/^[0-9]+(?:\.[0-9]+){0,4}(?:[a-z][a-z0-9]*)?$/.test(version)); });
    return c.finish();
  } catch (error) { return c.fail(error); }
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv, options = {}; let output;
  try {
    guard('ARGUMENTS', () => {
      assert(['probe', 'system', 'docker', 'browsers', 'browser-plan'].includes(command) );
      for (let i = 0; i < args.length; i += 2) { if (args[i] === '--system-deps-ready') { assert(command === 'browsers' && !options[args[i]]); options[args[i]] = true; i--; continue; } assert(['--output', '--state', '--cache-dir', '--playwright-root', '--apt-state'].includes(args[i]) && !options[args[i]] && args[i + 1] && path.isAbsolute(args[i + 1])); options[args[i]] = args[i + 1]; }
      const required = { probe: ['--output'], system: ['--output', '--state', '--cache-dir'], docker: ['--output'], browsers: ['--output', '--playwright-root', '--apt-state'], 'browser-plan': ['--output', '--playwright-root', '--apt-state', '--state'] }[command];
      assert.deepEqual(Object.keys(options).sort(), [...required, ...(options['--system-deps-ready'] ? ['--system-deps-ready'] : [])].sort()); output = options['--output'];
    });
    const operations = { probe: () => diagnosePreparation(), system: () => prepareSystem({ state: options['--state'], cacheDir: options['--cache-dir'] }), docker: () => prepareDocker(), browsers: () => prepareBrowsers({ playwrightRoot: options['--playwright-root'], aptState: options['--apt-state'], systemDepsReady: !!options['--system-deps-ready'] }), 'browser-plan': () => planBrowserDependencies({ playwrightRoot: options['--playwright-root'], aptState: options['--apt-state'], state: options['--state'] }) };
    const receipt = await operations[command](); put(output, receipt); if (command === 'browser-plan' && process.env.GITHUB_OUTPUT) { assert(['READY', 'NEEDS_INSTALL'].includes(receipt.planStatus)); appendFileSync(process.env.GITHUB_OUTPUT, 'plan_status=' + receipt.planStatus + '\n'); } console.log(JSON.stringify({ status: receipt.status, mode: command })); return 0;
  } catch (error) {
    retainPrivateFailure(error, process.env, ['probe', 'system', 'docker', 'browsers', 'browser-plan'].includes(command) ? command : 'invalid');
    let binding = null; try { validateJob(process.env); binding = planningBinding(process.env); } catch {}
    const receipt = error instanceof PreparationError && error.receipt ? error.receipt : { binding, schemaVersion: 1, kind: 'reader-public-full-preparation', mode: ['probe', 'system', 'docker', 'browsers', 'browser-plan'].includes(command) ? command : 'invalid', status: 'FAIL', failureCode: error instanceof PreparationError ? error.code : 'CONTRACT', stages: [] };
    try { if (output) put(output, receipt); } catch { /* Existing output is never replaced. */ }
    console.error(JSON.stringify({ status: 'FAIL', mode: receipt.mode, failureCode: receipt.failureCode })); return 1;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === SELF) process.exitCode = await main();
