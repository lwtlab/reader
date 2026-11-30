import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CARGO_AUDIT_TOOL = Object.freeze({ rust: '1.100.0', version: '0.23.0', node: '24.22.0' });
const here = fileURLToPath(new URL('.', import.meta.url));
const hosts = { 'darwin-arm64': 'aarch64-apple-darwin', 'darwin-x64': 'x86_64-apple-darwin', 'linux-x64': 'x86_64-unknown-linux-gnu', 'win32-x64': 'x86_64-pc-windows-msvc' };
const digest = value => createHash('sha256').update(value).digest('hex');

/** Bind cached Rust objects to the exact compiler release/commit and native host. */
export function verifyAuditCompiler(text, { platform = process.platform, arch = process.arch } = {}) {
  const expected = hosts[`${platform}-${arch}`]; assert.ok(expected, 'Unsupported audit-tool host');
  const lines = text.replace(/\r\n/g, '\n').trim().split('\n');
  assert.match(lines[0], /^rustc 1\.100\.0 \([a-f0-9]+ \d{4}-\d{2}-\d{2}\)$/);
  const fields = new Map();
  for (const line of lines.slice(1)) {
    const offset = line.indexOf(': '); assert.ok(offset > 0);
    const key = line.slice(0, offset); assert.ok(!fields.has(key), 'Repeated compiler field'); fields.set(key, line.slice(offset + 2));
  }
  assert.equal(fields.get('binary'), 'rustc'); assert.equal(fields.get('release'), CARGO_AUDIT_TOOL.rust);
  assert.equal(fields.get('host'), expected); assert.match(fields.get('commit-hash') ?? '', /^[a-f0-9]{40}$/);
  assert.match(fields.get('commit-date') ?? '', /^\d{4}-\d{2}-\d{2}$/);
  return { host: expected, compilerSha256: digest(lines.join('\n')) };
}

export function auditToolEnvironment(temporary, env = process.env) {
  const root = realpathSync.native(temporary);
  assert.ok(path.isAbsolute(root) && !/[\r\n]/.test(root));
  const cache = path.join(root, 'reader-public-cargo-audit-cache');
  const install = path.join(root, 'reader-public-cargo-audit-tool');
  const isolated = { ...env };
  // A product's target, remaps or wrapper must never change this public tool build.
  const blocked = new Set(['RUSTFLAGS', 'RUSTDOCFLAGS', 'RUSTC_WRAPPER', 'RUSTC_WORKSPACE_WRAPPER', 'RUSTC', 'RUSTDOC', 'CARGO_ENCODED_RUSTFLAGS', 'CARGO_ENCODED_RUSTDOCFLAGS', 'CARGO_INSTALL_ROOT', 'CARGO_HOME', 'CARGO_TARGET_DIR', 'RUSTUP_TOOLCHAIN', 'CARGO_INCREMENTAL']);
  let jobs, selectedToolchain;
  for (const key of Object.keys(isolated)) {
    const upper = key.toUpperCase();
    if (upper === 'CARGO_BUILD_JOBS') jobs = isolated[key];
    if (upper === 'RUSTUP_TOOLCHAIN') selectedToolchain = isolated[key];
    if (blocked.has(upper) || /^CARGO_(?:SOURCE_|REGISTRIES_|BUILD_|TARGET_|PROFILE_)/.test(upper)) delete isolated[key];
  }
  // A selected stable alias can already contain the exact fixed compiler. Do not
  // download a duplicate named alias just to probe it; verify the actual identity.
  Object.assign(isolated, { CARGO_HOME: path.join(cache, 'cargo-home'),
    CARGO_TARGET_DIR: path.join(cache, 'target'), CARGO_INCREMENTAL: '0', CARGO_REGISTRIES_CRATES_IO_PROTOCOL: 'sparse',
    ...(jobs ? { CARGO_BUILD_JOBS: jobs } : {}), ...(selectedToolchain ? { RUSTUP_TOOLCHAIN: selectedToolchain } : {}) });
  return { temporary: root, cache, install, env: isolated };
}

export function cargoAuditCacheKey(compiler, { platform = process.platform, arch = process.arch, node = process.versions.node } = {}, files) {
  assert.equal(node, CARGO_AUDIT_TOOL.node);
  const parsed = verifyAuditCompiler(compiler, { platform, arch });
  const expected = ['cargo-audit-cache.mjs', '../.github/actions/cargo-audit-tools/action.yml'];
  const selected = files ?? expected.map(name => [name, readFileSync(path.join(here, name))]);
  assert.deepEqual(selected.map(([name]) => name), expected);
  return `reader-public-cargo-audit-v1-${platform}-${arch}-rust${CARGO_AUDIT_TOOL.rust}-audit${CARGO_AUDIT_TOOL.version}-${digest(JSON.stringify({ compiler: parsed, files: selected.map(([name, bytes]) => [name, digest(bytes)]) }))}`;
}

function ownedDirectory(directory) {
  try {
    const stat = lstatSync(directory); assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'Tool cache directory redirected');
    const actual = realpathSync.native(directory), expected = path.resolve(directory);
    assert.equal(process.platform === 'win32' ? actual.toLowerCase() : actual,
      process.platform === 'win32' ? expected.toLowerCase() : expected, 'Tool cache ancestors redirected');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    mkdirSync(directory);
  }
}

function verifyCacheLinks(cache) {
  let entries = 0;
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      assert.ok(++entries <= 200_000, 'Audit tool cache entry bound exceeded');
      const file = path.join(directory, entry.name), stat = lstatSync(file);
      if (stat.isSymbolicLink()) {
        const relative = path.relative(cache, realpathSync.native(file));
        assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), 'Audit cache link leaves the owned tool cache');
      } else if (stat.isDirectory()) visit(file);
      else assert.ok(stat.isFile(), 'Unsupported audit cache member');
    }
  }
  visit(cache);
}

/** Registry/git/build caches belong only to this public tool, never an app target. */
export function prepareAuditToolDirectories(state) {
  const expected = auditToolEnvironment(state.temporary, state.env);
  for (const field of ['cache', 'install']) assert.equal(state[field], expected[field], 'Audit cache must be outside application source');
  for (const field of ['CARGO_HOME', 'CARGO_TARGET_DIR']) assert.equal(state.env[field], expected.env[field], 'Audit cache must use the owned tool directories');
  ownedDirectory(state.cache); ownedDirectory(state.env.CARGO_HOME); ownedDirectory(state.env.CARGO_TARGET_DIR);
  assert.ok(readdirSync(state.cache).every(name => ['cargo-home', 'target'].includes(name)), 'Unexpected audit cache root input');
  // No cached config, credentials, installed tool, advisory database or source overlay.
  const allowed = new Set(['registry', 'git', '.package-cache', '.package-cache-mutate', '.global-cache']);
  assert.ok(readdirSync(state.env.CARGO_HOME).every(name => allowed.has(name)), 'Unexpected Cargo home cache input');
  for (const name of ['registry', 'git']) {
    const selected = path.join(state.env.CARGO_HOME, name);
    try { const stat = lstatSync(selected); assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'Cargo download cache redirected'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  verifyCacheLinks(state.cache);
  // Fresh installation is deliberately outside every restored/cache-save path.
  mkdirSync(state.install, { mode: 0o700 });
}

/** A fresh fixed install still runs on every cache hit; diagnostics stay encrypted. */
export function installCargoAudit(temporary, { run = execFileSync, env = process.env } = {}) {
  const state = auditToolEnvironment(temporary, env);
  const options = { cwd: state.temporary, env: state.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, maxBuffer: 65_536 };
  const compiler = verifyAuditCompiler(run('rustc', ['-vV'], options));
  assert.match(run('cargo', ['--version'], options).trim(), /^cargo 1\.100\.0 \(/);
  prepareAuditToolDirectories(state);
  const log = path.join(state.temporary, 'reader-private-build.log');
  try { const stat = lstatSync(log); assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'Private diagnostic path redirected'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  appendFileSync(log, '\n--- cargo-audit-tools ---\n', { mode: 0o600 });
  const execute = (file, args, timeout) => {
    try {
      const value = run(file, args, { ...options, cwd: state.install, timeout, maxBuffer: 16 * 1024 * 1024 });
      if (value) appendFileSync(log, value);
      return value;
    } catch (error) {
      for (const value of [error.stdout, error.stderr]) if (value) appendFileSync(log, String(value).slice(0, 16 * 1024 * 1024));
      appendFileSync(log, `\nTool command failed: status=${Number.isInteger(error.status) ? error.status : 'unknown'} code=${typeof error.code === 'string' ? error.code.slice(0, 64) : 'unknown'}\n`);
      throw error;
    }
  };
  execute('cargo', ['install', 'cargo-audit', '--version', CARGO_AUDIT_TOOL.version, '--locked', '--root', state.install, '--target-dir', state.env.CARGO_TARGET_DIR], 19 * 60_000);
  ownedDirectory(state.install);
  const bin = path.join(state.install, 'bin');
  const binStat = lstatSync(bin); assert.ok(binStat.isDirectory() && !binStat.isSymbolicLink(), 'Installed audit bin directory redirected');
  const binary = path.join(bin, process.platform === 'win32' ? 'cargo-audit.exe' : 'cargo-audit');
  const stat = lstatSync(binary); assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'Installed audit tool redirected');
  assert.equal(execute(binary, ['--version'], 10_000).trim(), `cargo-audit ${CARGO_AUDIT_TOOL.version}`);
  assert.deepEqual(verifyAuditCompiler(run('rustc', ['-vV'], options)), compiler, 'Compiler changed during tool preparation');
  verifyCacheLinks(state.cache);
  return { status: 'PASS', rust: CARGO_AUDIT_TOOL.rust, cargoAudit: CARGO_AUDIT_TOOL.version };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [operation, ...extra] = process.argv.slice(2); assert.equal(extra.length, 0);
    assert.ok(process.env.RUNNER_TEMP);
    if (operation === 'paths') {
      const state = auditToolEnvironment(process.env.RUNNER_TEMP); assert.ok(process.env.GITHUB_OUTPUT);
      const compiler = execFileSync('rustc', ['-vV'], { cwd: state.temporary, env: state.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, maxBuffer: 65_536 });
      appendFileSync(process.env.GITHUB_OUTPUT, `cache_root=${state.cache}\ninstall_root=${state.install}\nkey=${cargoAuditCacheKey(compiler)}\n`);
    } else {
      assert.equal(operation, 'install');
      console.log(JSON.stringify(installCargoAudit(process.env.RUNNER_TEMP)));
      const state = auditToolEnvironment(process.env.RUNNER_TEMP); assert.ok(process.env.GITHUB_PATH);
      appendFileSync(process.env.GITHUB_PATH, `${path.join(state.install, 'bin')}\n`);
    }
  } catch (error) {
    try {
      const state = auditToolEnvironment(process.env.RUNNER_TEMP);
      const log = path.join(state.temporary, 'reader-private-build.log');
      try { const stat = lstatSync(log); assert.ok(stat.isFile() && !stat.isSymbolicLink()); }
      catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
      appendFileSync(log, `\nAudit-tool preflight/install failed: ${String(error.message).slice(0, 16_384)}\n`, { mode: 0o600 });
      if (error.stderr) appendFileSync(log, String(error.stderr).slice(0, 65_536));
    } catch { /* An unavailable private log must not change the failed result. */ }
    console.error('Fixed cargo-audit tool preparation failed; inspect encrypted diagnostics.'); process.exitCode = 1;
  }
}
