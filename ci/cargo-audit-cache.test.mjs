import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditToolEnvironment, cargoAuditCacheKey, installCargoAudit, prepareAuditToolDirectories, verifyAuditCompiler } from './cargo-audit-cache.mjs';

const hosts = { 'darwin-arm64': 'aarch64-apple-darwin', 'darwin-x64': 'x86_64-apple-darwin', 'linux-x64': 'x86_64-unknown-linux-gnu', 'win32-x64': 'x86_64-pc-windows-msvc' };
const compiler = (platform = process.platform, arch = process.arch) => `rustc 1.100.0 (0ef1bc386 2026-11-09)\nbinary: rustc\ncommit-hash: 0ef1bc386059596dada8fb65b50425aab2ea637a\ncommit-date: 2026-11-09\nhost: ${hosts[`${platform}-${arch}`]}\nrelease: 1.100.0\nLLVM version: 23.1.5\n`;
function fixture(t) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'audit-tool-cache-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inherited = { ...process.env, CARGO_HOME: path.join(root, 'private-app-cargo'), CARGO_TARGET_DIR: path.join(root, 'private-app-target'),
    CARGO_BUILD_BUILD_DIR: path.join(root, 'private-app-intermediate'), CARGO_BUILD_TARGET: 'foreign-target', RUSTFLAGS: '--remap-path-prefix=PRIVATE-APP',
    RUSTUP_TOOLCHAIN: 'stable', RUSTC_WRAPPER: 'private-app-wrapper', CARGO_REGISTRIES_PRIVATE_TOKEN: 'AUTHORED-NOT-A-CREDENTIAL' };
  const state = auditToolEnvironment(root, inherited), calls = [];
  const run = (file, args, options) => {
    calls.push({ file, args, options });
    assert.equal(options.env.RUSTUP_TOOLCHAIN, 'stable');
    if (file === 'rustc') return compiler();
    if (file === 'cargo' && args[0] === '--version') return 'cargo 1.100.0 (3acc79c0c 2026-11-05)\n';
    if (file === 'cargo') {
      assert.deepEqual(args, ['install', 'cargo-audit', '--version', '0.23.0', '--locked', '--root', state.install, '--target-dir', state.env.CARGO_TARGET_DIR]);
      assert.equal(options.cwd, state.install); assert.equal(options.env.CARGO_HOME, state.env.CARGO_HOME);
      assert.ok(!options.env.RUSTFLAGS && !options.env.RUSTC_WRAPPER && !options.env.CARGO_BUILD_BUILD_DIR && !options.env.CARGO_BUILD_TARGET && !options.env.CARGO_REGISTRIES_PRIVATE_TOKEN);
      mkdirSync(path.join(state.install, 'bin'));
      writeFileSync(path.join(state.install, 'bin', process.platform === 'win32' ? 'cargo-audit.exe' : 'cargo-audit'), 'AUTHORED INSTALLED TOOL');
      writeFileSync(path.join(state.env.CARGO_TARGET_DIR, 'authored-tool-object'), 'AUTHORED PUBLIC TOOL OBJECT');
      return 'AUTHORED PRIVATE TOOL PREPARATION DIAGNOSTIC\n';
    }
    return 'cargo-audit 0.23.0\n';
  };
  return { root, state, inherited, run, calls };
}

for (const [target, host] of Object.entries(hosts)) {
  test(`${target}: cache binds fixed native Rust compiler release, commit and source contract`, () => {
    const [platform, arch] = target.split('-'), text = compiler(platform, arch), context = { platform, arch };
    assert.equal(verifyAuditCompiler(text, context).host, host);
    const key = cargoAuditCacheKey(text, context);
    assert.match(key, /rust1\.100\.0-audit0\.23\.0-[a-f0-9]{64}$/);
    assert.notEqual(key, cargoAuditCacheKey(text.replace('0ef1bc386059596dada8fb65b50425aab2ea637a', '1'.repeat(40)), context));
    for (const changed of [text.replaceAll('1.100.0', '1.100.1'), text.replace(host, 'foreign-target'), text.replace('release: 1.100.0', 'release: 1.100.0-nightly'), `${text}host: ${host}\n`]) assert.throws(() => cargoAuditCacheKey(changed, context));
    assert.throws(() => cargoAuditCacheKey(text, { ...context, node: '24.21.0' }));
  });
}

test('fresh fixed installation isolates every source/build path and captures diagnostics privately', t => {
  const f = fixture(t), result = installCargoAudit(f.root, { run: f.run, env: f.inherited });
  assert.deepEqual(result, { status: 'PASS', rust: '1.100.0', cargoAudit: '0.23.0' });
  assert.match(readFileSync(path.join(f.root, 'reader-private-build.log'), 'utf8'), /AUTHORED PRIVATE TOOL PREPARATION DIAGNOSTIC/);
  assert.equal(f.calls.filter(call => call.args[0] === 'install').length, 1);
  assert.equal(f.calls.at(-1).options.timeout, 10_000);
  assert.equal(f.calls.find(call => call.args[0] === 'install').options.timeout, 19 * 60_000);
  assert.throws(() => installCargoAudit(f.root, { run: f.run, env: f.inherited }), 'Existing installation cannot masquerade as a fresh verified tool');
});

test('case-insensitive Windows environment aliases cannot retain an application home, flags or wrappers', t => {
  const f = fixture(t), state = auditToolEnvironment(f.root, { rustflags: 'AUTHORED PRIVATE APP FLAGS', Cargo_Home: 'AUTHORED PRIVATE APP HOME', cargo_target_dir: 'AUTHORED PRIVATE APP TARGET', rustup_toolchain: 'stable', cargo_build_jobs: '2' });
  assert.equal(state.env.CARGO_HOME, f.state.env.CARGO_HOME);
  assert.equal(state.env.CARGO_TARGET_DIR, f.state.env.CARGO_TARGET_DIR);
  assert.equal(state.env.RUSTUP_TOOLCHAIN, 'stable'); assert.equal(state.env.CARGO_BUILD_JOBS, '2');
  assert.ok(!Object.keys(state.env).some(key => ['rustflags', 'Cargo_Home', 'cargo_target_dir', 'rustup_toolchain', 'cargo_build_jobs'].includes(key)));
});

test('warm public tool objects can be reused only with a new installed root', t => {
  const f = fixture(t);
  installCargoAudit(f.root, { run: f.run, env: f.inherited });
  rmSync(f.state.install, { recursive: true });
  assert.match(readFileSync(path.join(f.state.env.CARGO_TARGET_DIR, 'authored-tool-object'), 'utf8'), /PUBLIC TOOL OBJECT/);
  installCargoAudit(f.root, { run: f.run, env: f.inherited });
  assert.equal(f.calls.filter(call => call.args[0] === 'install').length, 2, 'Cache hit still runs the locked install');
});

test('redirected cache roots, inherited credentials/config and external source links fail before install', t => {
  for (const change of ['root-link', 'target-link', 'home-link', 'registry-link', 'nested-link', 'credentials', 'config', 'extra-root', 'app-target']) {
    const f = fixture(t), external = path.join(f.root, 'authored-private-app'); mkdirSync(external);
    mkdirSync(f.state.cache);
    if (change === 'root-link') { rmSync(f.state.cache, { recursive: true }); symlinkSync(external, f.state.cache, process.platform === 'win32' ? 'junction' : 'dir'); }
    else if (change === 'target-link') symlinkSync(external, f.state.env.CARGO_TARGET_DIR, process.platform === 'win32' ? 'junction' : 'dir');
    else if (change === 'home-link') symlinkSync(external, f.state.env.CARGO_HOME, process.platform === 'win32' ? 'junction' : 'dir');
    else if (change === 'extra-root') writeFileSync(path.join(f.state.cache, 'private-source.js'), 'AUTHORED PRIVATE SOURCE');
    else if (change === 'app-target') {
      const forged = { ...f.state, env: { ...f.state.env, CARGO_TARGET_DIR: external } };
      assert.throws(() => prepareAuditToolDirectories(forged)); continue;
    } else {
      mkdirSync(f.state.env.CARGO_HOME);
      if (change === 'registry-link') symlinkSync(external, path.join(f.state.env.CARGO_HOME, 'registry'), process.platform === 'win32' ? 'junction' : 'dir');
      if (change === 'nested-link') {
        const registry = path.join(f.state.env.CARGO_HOME, 'registry'); mkdirSync(registry);
        symlinkSync(external, path.join(registry, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
      }
      if (change === 'credentials') writeFileSync(path.join(f.state.env.CARGO_HOME, 'credentials.toml'), 'AUTHORED NOT CREDENTIALS');
      if (change === 'config') writeFileSync(path.join(f.state.env.CARGO_HOME, 'config.toml'), '[source.crates-io]\nreplace-with="private"\n');
    }
    assert.throws(() => installCargoAudit(f.root, { run: f.run, env: f.inherited }));
    assert.equal(f.calls.filter(call => call.args[0] === 'install').length, 0, change);
  }
});

test('wrong installed version and compiler errors remain failed and never export a cached binary', t => {
  const f = fixture(t);
  assert.throws(() => installCargoAudit(f.root, { env: f.inherited, run: (file, args, options) => file.endsWith('cargo-audit') || file.endsWith('cargo-audit.exe') ? 'cargo-audit 0.22.0\n' : f.run(file, args, options) }));
  const g = fixture(t);
  assert.throws(() => installCargoAudit(g.root, { env: g.inherited, run: (file, args, options) => {
    if (file === 'cargo' && args[0] === 'install') {
      const error = new Error('AUTHORED COMPILER FAILURE'); error.status = 17; error.stderr = 'AUTHORED PRIVATE ERROR\n'; throw error;
    }
    return g.run(file, args, options);
  } }));
  const log = readFileSync(path.join(g.root, 'reader-private-build.log'), 'utf8');
  assert.match(log, /AUTHORED PRIVATE ERROR/); assert.match(log, /status=17/);
});

test('installed bin parent cannot redirect a fresh tool version check outside its owned root', t => {
  const f = fixture(t), outside = path.join(f.root, 'outside-installed-bin');
  let externalExecuted = false;
  assert.throws(() => installCargoAudit(f.root, { env: f.inherited, run: (file, args, options) => {
    if (file !== 'cargo' && file !== 'rustc') externalExecuted = true;
    const output = f.run(file, args, options);
    if (file === 'cargo' && args[0] === 'install') {
      const bin = path.join(f.state.install, 'bin'); renameSync(bin, outside);
      symlinkSync(outside, bin, process.platform === 'win32' ? 'junction' : 'dir');
    }
    return output;
  } }));
  assert.equal(externalExecuted, false);
});

test('composite restores/saves only public audit registry/git/object paths and always verifies a fresh install', () => {
  const action = readFileSync(new URL('../.github/actions/cargo-audit-tools/action.yml', import.meta.url), 'utf8');
  assert.match(action, /actions\/cache\/restore@v4/); assert.match(action, /actions\/cache\/save@v4/);
  assert.match(action, /cargo-home\/registry/); assert.match(action, /cargo-home\/git/); assert.match(action, /cache_root }}\/target/);
  assert.doesNotMatch(action, /restore-keys:|\.cargo\/bin|~\/\.cargo|source\/target|node_modules/);
  assert.ok(action.indexOf('cargo-audit-cache.mjs install') < action.indexOf('actions/cache/save@v4'));
});
