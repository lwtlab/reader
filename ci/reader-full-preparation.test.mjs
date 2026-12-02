import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { aptRequestProfileKey } from './apt-tools-cache.mjs';
import { diagnosePreparation, launchBrowsers, parseDependencyProbe, planBrowserDependencies, PREPARATION_TOOLS, prepareBrowsers, prepareDocker, prepareSystem, resolvePlaywright, runBrowserAptShim, runPublicTool, SYSTEM_PACKAGES } from './reader-full-preparation.mjs';

const host = { platform: 'linux', arch: 'x64', node: '24.22.0', os: 'ubuntu', version: '24.04' };
const key = 'reader-public-apt-v1-amd64-' + 'a'.repeat(64), hash = 'b'.repeat(64);
const versions = { chromium: '149.0.7827.55', firefox: '151.0', webkit: '26.0', chrome: '158.0.8236.107' };
const required = ['libalpha1', 'libbeta2', 'fonts-test'];
const result = (stdout = '', status = 0, stderr = '') => ({ status, stdout, stderr, signal: null, errored: false });
const profile = aptRequestProfileKey;
function fixture(t, { browserPackages = false, missing = false, transitive = false } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'reader-public-preparation-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = [], env = { RUNNER_TEMP: root, GITHUB_REPOSITORY: 'lwtlab/reader', GITHUB_SHA: 'c'.repeat(40), GITHUB_RUN_ID: '71', GITHUB_RUN_ATTEMPT: '1', GITHUB_JOB: 'full', PATH: process.env.PATH, CI: '1', GH_TOKEN: 'authored-not-forwarded' };
  const packages = browserPackages ? [...required].sort() : [...SYSTEM_PACKAGES];
  const state = { status: 'PASS', phase: 'installed', key, packages, profileKey: profile(packages, browserPackages) };
  const apt = {
    aptRequestProfileKey: profile,
    verifyFreshAptState(file, options) { assert.equal(options.env, env); calls.push(['fresh-proof', file]); return state; },
    planAptTools(options) { calls.push(['apt-plan', options]); return { status: 'PASS', key, timings: { updateMs: 2, resolveMs: 3 } }; },
    installAptTools(options) { calls.push(['apt-install', options]); return { status: 'PASS', key, timings: { downloadMs: 4, installMs: 5 } }; },
  };
  const cli = path.join(root, 'public-playwright', 'cli.js');
  const playwrightResolver = () => ({ version: '1.61.1', browserPolicySha256: hash, cli, api: {} });
  let dryRuns = 0;
  const run = (program, args, options) => {
    assert(!options.env.GH_TOKEN); calls.push([program, args, options.env]);
    if (args[0] === '--version') return result('apt 2.8.4 (amd64)\n');
    if (args.includes('image')) return result(JSON.stringify([{ Id: 'sha256:' + hash, Os: 'linux', Architecture: 'amd64', RepoTags: [PREPARATION_TOOLS.postgres] }]));
    if (args[0] === 'install' && args.includes('-s')) return result('Reading lists\n');
    if (args.includes('--dry-run')) {
      if (options.env.READER_BROWSER_APT_PLAN_STATE) {
        const bin = options.env.PATH.split(path.delimiter)[0];
        assert.equal(statSync(path.join(bin, 'apt-get')).mode & 0o777, 0o555);
        assert.equal(statSync(path.join(bin, 'apt-get.mjs')).mode & 0o777, 0o555);
        let stdout = '', stderr = '';
        const code = runBrowserAptShim(['install', '-s', '--no-install-recommends', ...required], {
          env: options.env, stdout: chunk => { stdout += chunk; }, stderr: chunk => { stderr += chunk; },
          run: (binary, argv) => { assert.equal(binary, '/usr/bin/apt-get'); assert.deepEqual(argv, ['install', '-s', '--no-install-recommends', ...required]); return { status: 0, stdout: missing ? `Inst ${transitive ? 'libgamma3' : 'libalpha1'} (1.0 Ubuntu:24.04/noble [amd64])\n` : 'Reading package lists...\n', stderr: '', signal: null }; },
        });
        assert.equal(code, 0); assert(!stderr); assert(stdout.length > 0);
        return missing ? result(`Missing system dependencies (1):\n  ${transitive ? 'libgamma3' : 'libalpha1'}\n`, 1) : result('All system dependencies are installed.\n');
      }
      return missing && dryRuns++ === 0 ? result('Missing system dependencies (1):\n  libalpha1\n', 1) : result('All system dependencies are installed.\n');
    }
    return result();
  };
  const options = { host, env, apt, run, playwrightResolver, launch: async () => ({ ...versions }), playwrightRoot: path.join(root, 'public-playwright'), aptState: path.join(root, 'apt-state') };
  return { root, calls, env, apt, state, run, options, cli };
}

test('fixed public tool context locks Playwright without application packages and preserves the original system set', () => {
  const pkg = JSON.parse(readFileSync(new URL('./full-preparation-tools/package.json', import.meta.url)));
  const lock = JSON.parse(readFileSync(new URL('./full-preparation-tools/package-lock.json', import.meta.url)));
  assert.deepEqual(pkg.dependencies, { playwright: '1.61.1' }); assert.equal(lock.lockfileVersion, 3);
  for (const [name, entry] of Object.entries(lock.packages)) if (name) {
    assert(/^https:\/\/registry.npmjs.org\//.test(entry.resolved)); assert(/^sha512-/.test(entry.integrity)); assert(!entry.link);
  }
  assert.deepEqual(SYSTEM_PACKAGES, ['ffmpeg', 'build-essential', 'pkg-config', 'libssl-dev']);
});

test('read-only host diagnostics time the APT simulation without claiming fresh readiness', async t => {
  const f = fixture(t), receipt = await diagnosePreparation({ host, run: f.run, env: f.env });
  assert.equal(receipt.status, 'PASS'); assert.deepEqual(receipt.binding, { repository: 'lwtlab/reader', workflow: f.env.GITHUB_SHA, run: '71', attempt: '1', job: 'full' }); assert.equal(receipt.freshIndexesVerified, false); assert.equal(receipt.aptVersion, '2.8.4');
  assert.deepEqual(f.calls.filter(row => Array.isArray(row[1])).map(row => row[1]), [['--version'], ['install', '-s', '--no-install-recommends', ...SYSTEM_PACKAGES]]);
});

test('uncached system preparation delegates to the authoritative APT phases then pulls the exact PostgreSQL image', async t => {
  const f = fixture(t), state = path.join(f.root, 'system'), cacheDir = path.join(f.root, 'empty-cache');
  const receipt = await prepareSystem({ ...f.options, state, cacheDir });
  assert.equal(receipt.status, 'PASS'); assert.deepEqual(receipt.apt.planTimings, { updateMs: 2, resolveMs: 3 });
  assert.deepEqual(receipt.stages.map(row => row.stage), ['system-apt-plan', 'system-apt-install', 'docker-pull', 'docker-image-identity']);
  assert.deepEqual(f.calls[0][1].packages, SYSTEM_PACKAGES); assert.equal(f.calls[1][1].cacheDir, cacheDir);
  assert.deepEqual(f.calls[2][1], ['--host', 'unix:///var/run/docker.sock', 'pull', 'postgres:17.7-bookworm']);
});

test('system and Docker failures retain bounded stage timing and cannot bless a foreign image', async t => {
  const f = fixture(t);
  await assert.rejects(prepareDocker({ ...f.options, run: () => result('authored private failure', 9) }), error => error.code === 'DOCKER_PULL' && error.receipt.stages[0].exitCode === 9);
  await assert.rejects(prepareDocker({ ...f.options, run: (_program, args) => args.includes('image') ? result(JSON.stringify([{ Id: 'sha256:' + hash, Os: 'linux', Architecture: 'arm64', RepoTags: ['postgres:17.7-bookworm'] }])) : result() }), error => error.code === 'DOCKER_IDENTITY');
  const receipt = await prepareDocker(f.options); assert.equal(receipt.postgresImage, 'sha256:' + hash);
});

test('dependency dry-run accepts only exact successful presence or an exact sorted missing list', () => {
  assert.deepEqual(parseDependencyProbe(result('All system dependencies are installed.\n')), { status: 'PRESENT', missing: [] });
  assert.deepEqual(parseDependencyProbe(result('Missing system dependencies (2):\n  libalpha1\n  libbeta2\n', 1)).missing, ['libalpha1', 'libbeta2']);
  for (const value of [result('Failed to install browser dependencies\nauthored raw path', 1), result('All system dependencies are installed.', 1), result('Missing system dependencies (2):\n  libalpha1\n', 1), result('Missing system dependencies (1):\n  ../bad\n', 1), result('All system dependencies are installed.', 0, 'warning'), { ...result('All system dependencies are installed.'), signal: 'SIGTERM' }]) assert.throws(() => parseDependencyProbe(value));
});

test('baseline reuses only verified complete OS dependencies while downloads, official Chrome install and four launches remain', async t => {
  const f = fixture(t), receipt = await prepareBrowsers(f.options);
  assert.equal(receipt.systemDependencies.status, 'REUSED_VERIFIED'); assert.deepEqual(receipt.browserVersions, versions);
  const commands = f.calls.filter(row => Array.isArray(row[1])).map(row => row[1].slice(1));
  assert.deepEqual(commands, [['install-deps', '--dry-run', 'chromium', 'firefox', 'webkit', 'chrome'], ['install', 'chromium', 'firefox', 'webkit'], ['install', 'chrome']]);
  assert(!JSON.stringify(receipt).includes(f.root)); assert(!JSON.stringify(receipt).includes('authored-not-forwarded'));
});

test('baseline genuinely installs missing OS dependencies and confirms them before browser downloads', async t => {
  const f = fixture(t, { missing: true }), receipt = await prepareBrowsers(f.options);
  assert.equal(receipt.systemDependencies.status, 'INSTALLED');
  const commands = f.calls.filter(row => Array.isArray(row[1])).map(row => row[1].slice(1));
  assert.deepEqual(commands.slice(0, 3), [['install-deps', '--dry-run', 'chromium', 'firefox', 'webkit', 'chrome'], ['install-deps', 'chromium', 'firefox', 'webkit', 'chrome'], ['install-deps', '--dry-run', 'chromium', 'firefox', 'webkit', 'chrome']]);
});

test('stale, planned, foreign or wrong-policy APT proof stops before touching browser tools', async t => {
  for (const mutate of [f => { f.apt.verifyFreshAptState = () => { throw Error('private drift'); }; }, f => { f.state.phase = 'planned'; }, f => { f.state.key = 'invalid'; }, f => { f.state.packages = ['libforeign']; }, f => { f.state.profileKey = 'wrong policy'; }]) {
    const f = fixture(t); mutate(f);
    await assert.rejects(prepareBrowsers(f.options), error => error.code === 'APT_STATE');
    assert(!f.calls.some(row => row[0] === process.execPath));
  }
});

test('browser planning captures every official dry-run package through an owned read-only transparent APT shim', async t => {
  for (const missing of [false, true]) {
    const f = fixture(t, { missing }), state = path.join(f.root, 'browser-plan');
    const receipt = await planBrowserDependencies({ ...f.options, state });
    assert.equal(receipt.planStatus, missing ? 'NEEDS_INSTALL' : 'READY');
    const all = JSON.parse(readFileSync(path.join(state, 'required-packages.json')));
    assert.deepEqual(all, [...required].sort()); assert.equal(all.length, 3); // Not merely the one missing package.
    const captured = JSON.parse(readFileSync(path.join(state, 'apt-capture.json')));
    assert.equal(captured.simulation.exitCode, 0); assert.deepEqual(captured.args, ['install', '-s', '--no-install-recommends', ...required]);
    assert.equal(f.env.PATH, process.env.PATH); assert(!f.env.READER_BROWSER_APT_PLAN_STATE);
    const child = spawnSync(path.join(state, 'bin/apt-get'), ['update'], { env: { ...f.env, READER_BROWSER_APT_PLAN_STATE: state, READER_BROWSER_APT_PLAN_NONCE: JSON.parse(readFileSync(path.join(state, 'context.json'))).nonce }, encoding: 'utf8' });
    assert.equal(child.status, 1); assert.equal(child.stdout, ''); assert.equal(child.stderr, 'Browser APT planning contract rejected.\n');
  }
});

test('browser planning rejects real simulate failure, missing capture and inconsistent Playwright result', async t => {
  for (const fault of ['missing-capture', 'simulate-failure', 'wrong-count', 'wrong-nonce']) {
    const f = fixture(t), state = path.join(f.root, 'plan');
    const run = (program, args, options) => {
      if (!args.includes('--dry-run')) return f.run(program, args, options);
      if (fault === 'missing-capture') return result('All system dependencies are installed.');
      const response = f.run(program, args, options), file = path.join(state, 'apt-capture.json'), capture = JSON.parse(readFileSync(file));
      if (fault === 'simulate-failure') capture.simulation.exitCode = 100;
      if (fault === 'wrong-nonce') capture.nonce = '0'.repeat(36);
      writeFileSync(file, JSON.stringify(capture));
      return fault === 'wrong-count' ? result('Missing system dependencies (1):\n  libalpha1\n', 1) : response;
    };
    await assert.rejects(planBrowserDependencies({ ...f.options, state, run }), error => error.code === 'BROWSER_PLAN');
  }
});

test('prepared browser dependency lane requires the full package profile, repeats real dry-run and never repeats install-deps', async t => {
  const f = fixture(t, { browserPackages: true }), receipt = await prepareBrowsers({ ...f.options, systemDepsReady: true });
  assert.equal(receipt.systemDependencies.status, 'PREPARED_VERIFIED');
  const commands = f.calls.filter(row => Array.isArray(row[1])).map(row => row[1].slice(1));
  assert.equal(commands.filter(args => args[0] === 'install-deps').length, 1); assert(commands[0].includes('--dry-run'));
  const bad = fixture(t, { browserPackages: true, missing: true });
  await assert.rejects(prepareBrowsers({ ...bad.options, systemDepsReady: true }), error => error.code === 'BROWSER_DEPS_CONFIRM');
  assert(!bad.calls.some(row => Array.isArray(row[1]) && row[1].includes('install')));
});

test('Playwright package identity is exact and CLI failures expose no raw values or paths', async t => {
  const f = fixture(t), root = path.join(f.root, 'public-tool'); mkdirSync(root);
  writeFileSync(path.join(root, 'package.json'), '{}');
  const packageDir = path.join(root, 'node_modules/playwright'), core = path.join(root, 'node_modules/playwright-core');
  for (const dir of [packageDir, core]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ version: '1.61.1', main: 'index.js' }));
  writeFileSync(path.join(packageDir, 'index.js'), 'module.exports = {};'); writeFileSync(path.join(packageDir, 'cli.js'), '');
  writeFileSync(path.join(core, 'package.json'), JSON.stringify({ version: '1.61.1' })); writeFileSync(path.join(core, 'browsers.json'), '{}');
  assert.equal(resolvePlaywright(root).version, '1.61.1');
  writeFileSync(path.join(core, 'package.json'), JSON.stringify({ version: '1.61.2' })); assert.throws(() => resolvePlaywright(root));
  const output = path.join(f.root, 'never-overwritten.json'); writeFileSync(output, 'AUTHORED ORIGINAL');
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./reader-full-preparation.mjs', import.meta.url)), 'browsers', '--playwright-root', root, '--apt-state', path.join(f.root, 'private-state'), '--output', output], { encoding: 'utf8', env: { ...process.env, GH_TOKEN: 'authored-no-output' } });
  assert.notEqual(child.status, 0); assert(!child.stderr.includes(f.root)); assert(!child.stderr.includes('authored-no-output')); assert.equal(readFileSync(output, 'utf8'), 'AUTHORED ORIGINAL');
});

test('browser launch verification closes every real API seam and rejects invalid returned versions', async () => {
  let launched = 0, closed = 0; const optionsSeen = [];
  const api = Object.fromEntries(['chromium', 'firefox', 'webkit'].map(name => [name, { launch: async options => { launched++; optionsSeen.push({name, options}); return { version: () => options.channel === 'chrome' ? versions.chrome : versions[name], close: async () => { closed++; } }; } }]));
  assert.deepEqual(await launchBrowsers(api), versions); assert.equal(launched, 4); assert.equal(closed, 4);
  const chromiumArgs = ['--disable-updater-scheduler', '--no-sandbox', '--disable-dev-shm-usage'];
  assert.deepEqual(optionsSeen, [
    {name: 'chromium', options: {headless: true, timeout: 15000, args: chromiumArgs}},
    {name: 'firefox', options: {headless: true, timeout: 15000}},
    {name: 'webkit', options: {headless: true, timeout: 15000}},
    {name: 'chromium', options: {headless: true, timeout: 15000, channel: 'chrome', args: chromiumArgs}},
  ]);
  api.firefox.launch = async () => ({ version: () => 'authored-private-value', close: async () => { closed++; } });
  await assert.rejects(launchBrowsers(api)); assert.equal(closed, 6);
});


test('uncached comparison refuses an occupied cache and receipts bind the actual job', async t => {
  const f = fixture(t), cacheDir = path.join(f.root, 'occupied'); mkdirSync(cacheDir);
  await assert.rejects(prepareSystem({ ...f.options, state: path.join(f.root, 'new-state'), cacheDir }), error => error.code === 'ARGUMENTS');
  assert.equal(f.calls.length, 0);
  const output = path.join(f.root, 'receipt.json');
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./reader-full-preparation.mjs', import.meta.url)), 'browsers', '--playwright-root', path.join(f.root, 'absent-tool'), '--apt-state', path.join(f.root, 'absent-state'), '--output', output], { encoding: 'utf8', env: { ...process.env, ...f.env } });
  assert.notEqual(child.status, 0); const receipt = JSON.parse(readFileSync(output));
  assert.deepEqual(receipt.binding, { repository: 'lwtlab/reader', workflow: f.env.GITHUB_SHA, run: '71', attempt: '1', job: 'full' });
  assert(!child.stderr.includes(f.root));
});


test('official dry-run transitive Inst entries are preserved without adding them to requested packages', async t => {
  const f = fixture(t, { missing: true, transitive: true }), state = path.join(f.root, 'transitive-plan');
  const receipt = await planBrowserDependencies({ ...f.options, state });
  assert.equal(receipt.planStatus, 'NEEDS_INSTALL'); assert.equal(receipt.missingCount, 1);
  assert.deepEqual(JSON.parse(readFileSync(path.join(state, 'required-packages.json'))), [...required].sort());
  assert(!required.includes('libgamma3'));
});


test('real browser launch API exceptions retain their cause and exit context only in the private log', t => {
  const f = fixture(t), marker = 'AUTHORED_BROWSER_CALL_LOG_73921', nested = 'AUTHORED_BROWSER_STDERR_73922';
  writeFileSync(path.join(f.root, 'reader-private-build.log'), 'AUTHORED PRIOR PRIVATE STEP\n', {mode: 0o600});
  const helper = new URL('./reader-full-preparation.mjs', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import {prepareBrowsers, launchBrowsers, SYSTEM_PACKAGES} from ${JSON.stringify(helper)};
    import {aptRequestProfileKey} from ${JSON.stringify(new URL('./apt-tools-cache.mjs', import.meta.url).href)};
    const original = Object.assign(new Error(${JSON.stringify(marker)}, {cause: new Error(${JSON.stringify(nested)})}), {status: 57, signal: 'SIGTERM', stderr: ${JSON.stringify(nested)}});
    const api = {chromium: {launch: async () => {throw original;}}};
    try {
      await prepareBrowsers({host: ${JSON.stringify(host)}, env: process.env, aptState: '/authored/state', playwrightRoot: '/authored/playwright',
        apt: {verifyFreshAptState: () => ({status: 'PASS', phase: 'installed', key: ${JSON.stringify(key)}, packages: SYSTEM_PACKAGES, profileKey: aptRequestProfileKey(SYSTEM_PACKAGES)}), aptRequestProfileKey},
        playwrightResolver: () => ({cli: '/authored/playwright/cli.js', version: '1.61.1', browserPolicySha256: ${JSON.stringify(hash)}, api}),
        run: (_program, args) => ({status: 0, stdout: args.includes('--dry-run') ? 'All system dependencies are installed.' : '', stderr: '', signal: null, errored: false}), launch: launchBrowsers});
      assert.fail('expected launch failure');
    } catch (error) {
      assert.equal(error.code, 'BROWSER_LAUNCH'); assert.equal(error.receipt.status, 'FAIL');
      assert.equal(error.receipt.stages.at(-1).status, 'FAIL');
      assert.equal(error.cause.cause, original); assert.equal(error.cause.cause.status, 57);
      assert(!error.diagnosticError);
      assert(!JSON.stringify(error.receipt).includes(${JSON.stringify(marker)}));
      console.error(JSON.stringify({status: error.receipt.status, failureCode: error.code}));
    }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {encoding: 'utf8', env: {...process.env, ...f.env}});
  assert.equal(child.status, 0, child.stderr); assert.equal(child.stdout, '');
  assert.equal(child.stderr, '{"status":"FAIL","failureCode":"BROWSER_LAUNCH"}\n');
  for (const value of [marker, nested, f.root]) assert(!child.stderr.includes(value));
  const log = path.join(f.root, 'reader-private-build.log'), detail = readFileSync(log, 'utf8');
  assert.equal(statSync(log).mode & 0o777, 0o600); assert(detail.startsWith('AUTHORED PRIOR PRIVATE STEP\n')); assert(detail.includes(marker)); assert(detail.includes(nested));
  assert(detail.includes('"status":57')); assert(detail.includes('"signal":"SIGTERM"'));
  assert.equal(detail.split('--- public-full-preparation failure ---').length, 2);
});

test('unsafe private logs are refused without replacing the original preparation failure', async t => {
  for (const kind of ['symlink', 'hardlink', 'mode', 'directory', ...(process.platform === 'win32' ? [] : ['fifo'])]) {
    const f = fixture(t), log = path.join(f.root, 'reader-private-build.log'), target = path.join(f.root, 'untouched');
    writeFileSync(target, 'AUTHORED ORIGINAL', {mode: 0o600});
    if (kind === 'symlink') symlinkSync(target, log);
    if (kind === 'hardlink') linkSync(target, log);
    if (kind === 'mode') { writeFileSync(log, 'AUTHORED ORIGINAL'); chmodSync(log, 0o644); }
    if (kind === 'directory') mkdirSync(log);
    if (kind === 'fifo') assert.equal(spawnSync('/usr/bin/mkfifo', [log]).status, 0);
    const original = Object.assign(new Error('AUTHORED PRIMARY'), {status: 71});
    await assert.rejects(prepareBrowsers({...f.options, launch: async () => {throw original;}}), error => {
      assert.equal(error.code, 'BROWSER_LAUNCH'); assert.equal(error.cause.cause, original);
      assert.equal(error.cause.cause.status, 71); assert.equal(error.receipt.failureCode, 'BROWSER_LAUNCH');
      assert.equal(error.diagnosticError.code, 'PRIVATE_LOG'); assert(error.diagnosticError.cause); return true;
    });
    assert.equal(readFileSync(target, 'utf8'), 'AUTHORED ORIGINAL');
    if (kind === 'mode') assert.equal(readFileSync(log, 'utf8'), 'AUTHORED ORIGINAL');
  }
});

test('invalid job environment cannot select a raw diagnostic log destination or expose it publicly', t => {
  const f = fixture(t), output = path.join(f.root, 'invalid-job-receipt.json');
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./reader-full-preparation.mjs', import.meta.url)), 'probe', '--output', output], {
    encoding: 'utf8', env: {...process.env, ...f.env, GITHUB_REPOSITORY: 'authored/invalid-private-repository'},
  });
  assert.equal(child.status, 1); assert.equal(child.stdout, '');
  assert(!child.stderr.includes(f.root)); assert(!child.stderr.includes('authored/invalid-private-repository'));
  assert(!existsSync(path.join(f.root, 'reader-private-build.log')));
  assert.equal(JSON.parse(readFileSync(output)).binding, null);
});


test('private exception diagnostics bound large text and stop cyclic cause chains', async t => {
  const f = fixture(t), original = new Error('AUTHORED_BOUNDED_CONTEXT');
  original.stack = 'AUTHORED_STACK_PREFIX' + 'x'.repeat(40000); original.cause = original;
  await assert.rejects(prepareBrowsers({...f.options, launch: async () => {throw original;}}), error => {
    assert.equal(error.cause.cause, original); assert(!error.diagnosticError); return true;
  });
  const record = JSON.parse(readFileSync(path.join(f.root, 'reader-private-build.log'), 'utf8').trim().split('\n').at(-1));
  assert.equal(record.failureCode, 'BROWSER_LAUNCH'); assert.equal(record.stages.at(-1).status, 'FAIL');
  assert.equal(record.chain.length, 3); assert.equal(record.chain.at(-1).stack.length, 8192);
});


test('real subprocess success, exit, ENOENT and SIGTERM retain native status and private failure causes', async t => {
  const f = fixture(t);
  const passed = runPublicTool(process.execPath, ['-e', 'process.exit(0)'], {env: f.env});
  assert.equal(passed.status, 0); assert.equal(passed.signal, null); assert.equal(passed.error, undefined);
  for (const kind of ['exit', 'missing', ...(process.platform === 'win32' ? [] : ['signal'])]) {
    const program = kind === 'missing' ? path.join(f.root, 'authored-absent-executable') : process.execPath;
    const args = kind === 'exit' ? ['-e', 'process.exit(7)'] : kind === 'signal' ? ['-e', "process.kill(process.pid, 'SIGTERM')"] : [];
    const actual = runPublicTool(program, args, {env: f.env});
    assert.equal(actual.status, kind === 'exit' ? 7 : null); assert.equal(actual.signal, kind === 'signal' ? 'SIGTERM' : null);
    if (kind === 'missing') assert.equal(actual.error.code, 'ENOENT'); else assert.equal(actual.error, undefined);
    await assert.rejects(prepareDocker({...f.options, run: () => actual}), error => {
      assert.equal(error.code, 'DOCKER_PULL'); assert.equal(error.receipt.status, 'FAIL');
      const row = error.receipt.stages[0]; assert.equal(row.exitCode, actual.status); assert.equal(row.signal, actual.signal);
      const context = error.cause.cause; assert.equal(context.status, actual.status); assert.equal(context.signal, actual.signal);
      assert.equal(context.cause, actual.error); assert(!JSON.stringify(error.receipt).includes(f.root));
      assert(!JSON.stringify(error.receipt).includes('ENOENT')); return true;
    });
  }
  const unsafe = 'AUTHORED_UNRECOGNISED_SIGNAL';
  await assert.rejects(prepareDocker({...f.options, run: () => ({...result(), signal: unsafe})}), error => {
    assert.equal(error.code, 'DOCKER_PULL'); assert(!JSON.stringify(error.receipt).includes(unsafe));
    assert(!Object.hasOwn(error.receipt.stages[0], 'signal')); assert.equal(error.cause.cause.signal, unsafe); return true;
  });
  const detail = readFileSync(path.join(f.root, 'reader-private-build.log'), 'utf8');
  assert(detail.includes(unsafe));
  assert(detail.includes('ENOENT')); assert(detail.includes('"status":null')); assert(detail.includes('"status":7'));
  if (process.platform !== 'win32') assert(detail.includes('"signal":"SIGTERM"'));
});


test('planning shim preserves real timeout and native transport causes privately while forwarding ordinary APT failures', async t => {
  for (const kind of ['apt-exit', 'missing', ...(process.platform === 'win32' ? [] : ['timeout', 'signal'])]) {
    const f = fixture(t), state = path.join(f.root, 'shim-transport');
    await planBrowserDependencies({...f.options, state}); unlinkSync(path.join(state, 'apt-capture.json'));
    const context = JSON.parse(readFileSync(path.join(state, 'context.json')));
    const env = {...f.env, READER_BROWSER_APT_PLAN_STATE: state, READER_BROWSER_APT_PLAN_NONCE: context.nonce};
    let stdout = '', stderr = '', actual;
    const code = runBrowserAptShim(['install', '-s', '--no-install-recommends', ...required], {
      env, stdout: text => {stdout += text;}, stderr: text => {stderr += text;},
      run: (_binary, _args, options) => {
        if (kind === 'apt-exit') actual = {status: 100, signal: null, stdout: 'AUTHORED APT OUT', stderr: 'AUTHORED APT ERR'};
        if (kind === 'missing') actual = spawnSync(path.join(f.root, 'authored-missing-shim-transport'), [], options);
        if (kind === 'timeout') actual = spawnSync(process.execPath, ['-e', "process.stdout.write('AUTHORED_TIMEOUT_CONTEXT');setInterval(()=>{},1000)"], {...options, timeout: 100});
        if (kind === 'signal') actual = spawnSync(process.execPath, ['-e', "process.kill(process.pid,'SIGTERM')"], options);
        return actual;
      },
    });
    if (kind === 'apt-exit') {
      assert.equal(code, 100); assert.equal(stdout, 'AUTHORED APT OUT'); assert.equal(stderr, 'AUTHORED APT ERR');
      assert.equal(JSON.parse(readFileSync(path.join(state, 'apt-capture.json'))).simulation.exitCode, 100);
      assert(!existsSync(path.join(f.root, 'reader-private-build.log')));
    } else {
      assert.equal(code, 1); assert.equal(stdout, ''); assert.equal(stderr, 'Browser APT planning contract rejected.\n');
      assert.equal(actual.status, null); assert(!existsSync(path.join(state, 'apt-capture.json')));
      const log = readFileSync(path.join(f.root, 'reader-private-build.log'), 'utf8');
      const record = JSON.parse(log.trim().split('\n').at(-1));
      assert.equal(record.failureCode, 'BROWSER_PLAN'); assert.equal(record.chain[1].status, null);
      if (kind === 'missing') { assert.equal(actual.error.code, 'ENOENT'); assert.equal(record.chain[2].code, 'ENOENT'); }
      if (kind === 'timeout') {
        assert.equal(actual.error.code, 'ETIMEDOUT'); assert.equal(record.chain[2].code, 'ETIMEDOUT');
        assert(log.includes('AUTHORED_TIMEOUT_CONTEXT'));
      }
      if (kind !== 'missing') { assert.equal(actual.signal, 'SIGTERM'); assert.equal(record.chain[1].signal, 'SIGTERM'); }
      assert(!stderr.includes(f.root)); assert(!stderr.includes('AUTHORED_TIMEOUT_CONTEXT'));
    }
  }
});

test('locked installed Playwright files allow package-store hardlinks while owned state stays independent', async t => {
  const f = fixture(t), root = path.join(f.root, 'hoisted-tool'), store = path.join(f.root, 'authored-public-store');
  mkdirSync(root); mkdirSync(store); writeFileSync(path.join(root, 'package.json'), '{}');
  const pw = path.join(root, 'node_modules/playwright'), core = path.join(root, 'node_modules/playwright-core');
  mkdirSync(pw, {recursive: true}); mkdirSync(core, {recursive: true});
  const files = [
    [pw, 'package.json', JSON.stringify({version: '1.61.1', main: 'index.js'})],
    [pw, 'cli.js', ''], [core, 'package.json', JSON.stringify({version: '1.61.1'})], [core, 'browsers.json', '{}'],
  ];
  for (const [index, [directory, name, bytes]] of files.entries()) {
    const stored = path.join(store, String(index)); writeFileSync(stored, bytes);
    linkSync(stored, path.join(directory, name)); assert.equal(statSync(path.join(directory, name)).nlink, 2);
  }
  writeFileSync(path.join(pw, 'index.js'), 'module.exports = {};');
  assert.equal(resolvePlaywright(root).version, '1.61.1');
  unlinkSync(path.join(core, 'browsers.json')); symlinkSync(path.join(store, '3'), path.join(core, 'browsers.json'));
  assert.throws(() => resolvePlaywright(root));

  const state = path.join(f.root, 'independent-state'); await planBrowserDependencies({...f.options, state});
  unlinkSync(path.join(state, 'apt-capture.json'));
  const context = JSON.parse(readFileSync(path.join(state, 'context.json'))); linkSync(path.join(state, 'context.json'), path.join(store, 'owned-context-copy'));
  let called = false, stderr = '';
  assert.equal(runBrowserAptShim(['install', '-s', '--no-install-recommends', ...required], {
    env: {...f.env, READER_BROWSER_APT_PLAN_STATE: state, READER_BROWSER_APT_PLAN_NONCE: context.nonce},
    run: () => {called = true; return result();}, stdout: () => assert.fail('unexpected output'), stderr: text => {stderr += text;},
  }), 1);
  assert.equal(stderr, 'Browser APT planning contract rejected.\n'); assert(!called);
  assert(!existsSync(path.join(state, 'apt-capture.json')));
});
