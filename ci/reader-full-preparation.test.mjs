import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { aptRequestProfileKey } from './apt-tools-cache.mjs';
import { diagnosePreparation, launchBrowsers, parseDependencyProbe, planBrowserDependencies, PREPARATION_TOOLS, prepareBrowsers, prepareDocker, prepareSystem, resolvePlaywright, runBrowserAptShim, SYSTEM_PACKAGES } from './reader-full-preparation.mjs';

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
  let launched = 0, closed = 0;
  const api = Object.fromEntries(['chromium', 'firefox', 'webkit'].map(name => [name, { launch: async options => { launched++; return { version: () => options.channel === 'chrome' ? versions.chrome : versions[name], close: async () => { closed++; } }; } }]));
  assert.deepEqual(await launchBrowsers(api), versions); assert.equal(launched, 4); assert.equal(closed, 4);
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
