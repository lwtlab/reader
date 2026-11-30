import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, lstatSync, readFileSync, realpathSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const PRIVACY_TOOLS = Object.freeze({ node: '24.22.0', go: '1.25.0', gitleaks: '8.30.1', asar: '3.4.1',
  module: 'github.com/zricethezav/gitleaks/v8', moduleSum: 'h1:PmEvCfVI7ti9dV3s5aMZUY7sS2GxRvG3yzih7E+cS3w=' });
const inputs = ['privacy-tools/package.json', 'privacy-tools/package-lock.json', 'privacy-tools/go.mod', 'privacy-tools/go.sum', 'privacy-tools-cache.mjs', '../.github/actions/privacy-tools/action.yml'];
const here = fileURLToPath(new URL('.', import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const physical = filename => realpathSync.native(filename);
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Cache identity includes exact runtime, host, dependency locks and verifier code. */
export function privacyToolsCacheKey({ platform = process.platform, arch = process.arch, node = process.versions.node } = {}, files) {
  assert.equal(node, PRIVACY_TOOLS.node, 'Use the fixed CI Node runtime');
  assert.ok(['darwin', 'linux', 'win32'].includes(platform) && ['x64', 'arm64'].includes(arch));
  const selected = files ?? inputs.map(name => [name, readFileSync(path.join(here, name))]);
  assert.deepEqual(selected.map(([name]) => name), inputs);
  const hash = digest(JSON.stringify(selected.map(([name, bytes]) => [name, digest(bytes)])));
  return `reader-public-privacy-v1-${platform}-${arch}-node${PRIVACY_TOOLS.node}-go${PRIVACY_TOOLS.go}-gitleaks${PRIVACY_TOOLS.gitleaks}-asar${PRIVACY_TOOLS.asar}-${hash}`;
}

export function verifyGoBuildInfo(text, { platform = process.platform, arch = process.arch } = {}) {
  const lines = text.replace(/\r\n/g, '\n').trimEnd().split('\n');
  assert.match(lines[0], /: go1\.25\.0$/);
  const info = lines.slice(1).map(line => line.trim().split('\t'));
  assert.deepEqual(info.filter(row => row[0] === 'path'), [['path', PRIVACY_TOOLS.module]]);
  assert.deepEqual(info.filter(row => row[0] === 'mod'), [['mod', PRIVACY_TOOLS.module, `v${PRIVACY_TOOLS.gitleaks}`, PRIVACY_TOOLS.moduleSum]]);
  assert.ok(!info.some(row => row[0] === '=>'), 'Replacement modules are not approved tool inputs');
  const settings = new Map(info.filter(row => row[0] === 'build').map(row => {
    assert.equal(row.length, 2); const offset = row[1].indexOf('='); assert.ok(offset > 0);
    return [row[1].slice(0, offset), row[1].slice(offset + 1)];
  }));
  assert.equal(settings.get('GOOS'), platform === 'win32' ? 'windows' : platform);
  assert.equal(settings.get('GOARCH'), arch === 'x64' ? 'amd64' : arch);
  assert.equal(settings.get('CGO_ENABLED'), '0');
  assert.equal(settings.get('-trimpath'), 'true');
  return true;
}

/** Verify downloaded public modules under a fresh, locked module context. */
export function verifyGoModuleCache(directory, { run = execFileSync, lockDirectory = path.join(here, 'privacy-tools'), env = process.env } = {}) {
  const originals = ['go.mod', 'go.sum'].map(name => [name, readFileSync(path.join(lockDirectory, name))]);
  const verifyLocks = () => {
    for (const [name, bytes] of originals) assert.deepEqual(readFileSync(path.join(directory, name)), bytes, 'Tool module verification lock changed');
  };
  verifyLocks();
  assert.equal(run('go', ['mod', 'verify'], { cwd: directory, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, maxBuffer: 1024 * 1024 }).trim(), 'all modules verified');
  verifyLocks();
  return true;
}

/** Check the fresh installation, never a cached node_modules or cached binary. */
export function verifyInstalledPrivacyTools(directory, { run = execFileSync } = {}) {
  const root = physical(directory);
  assert.ok(same(root, path.resolve(directory)), 'Tool installation must not be redirected');
  const binary = path.join(root, 'bin', process.platform === 'win32' ? 'gitleaks.exe' : 'gitleaks');
  assert.ok(lstatSync(binary).isFile() && !lstatSync(binary).isSymbolicLink());
  assert.equal(run(binary, ['version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, maxBuffer: 65_536 }).trim(), PRIVACY_TOOLS.gitleaks);
  verifyGoBuildInfo(run('go', ['version', '-m', binary], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, maxBuffer: 65_536 }));
  const original = readFileSync(path.join(here, 'privacy-tools/package-lock.json'));
  assert.deepEqual(readFileSync(path.join(root, 'package-lock.json')), original, 'Installed tool lock changed');
  const lock = JSON.parse(original);
  const installed = [];
  function packages(folder, prefix = 'node_modules') {
    assert.ok(lstatSync(folder).isDirectory() && !lstatSync(folder).isSymbolicLink());
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      if (item.name === '.bin' || item.name === '.package-lock.json') continue;
      assert.ok(item.isDirectory() && !item.isSymbolicLink(), 'Unexpected tool dependency entry');
      const name = `${prefix}/${item.name}`, absolute = path.join(folder, item.name);
      if (item.name.startsWith('@')) { packages(absolute, name); continue; }
      assert.ok(Object.hasOwn(lock.packages, name), 'Unapproved tool dependency');
      const file = path.join(absolute, 'package.json');
      assert.ok(lstatSync(file).isFile() && !lstatSync(file).isSymbolicLink());
      assert.equal(JSON.parse(readFileSync(file)).version, lock.packages[name].version, 'Installed dependency version differs from lock');
      installed.push(name);
      const nested = path.join(absolute, 'node_modules');
      try { lstatSync(nested); packages(nested, `${name}/node_modules`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  packages(path.join(root, 'node_modules'));
  assert.deepEqual(installed.sort(), Object.keys(lock.packages).filter(name => name).sort());
  const require = createRequire(path.join(root, 'package.json'));
  assert.equal(require('@electron/asar/package.json').version, PRIVACY_TOOLS.asar);
  const asar = require('@electron/asar');
  assert.equal(typeof asar.listPackage, 'function'); assert.equal(typeof asar.extractFile, 'function');
  return { status: 'PASS', gitleaks: PRIVACY_TOOLS.gitleaks, asar: PRIVACY_TOOLS.asar, packages: installed.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [operation, directory, ...extra] = process.argv.slice(2); assert.equal(extra.length, 0);
    if (operation === 'paths') {
      assert.ok(!directory && process.env.GITHUB_OUTPUT && process.env.RUNNER_TEMP);
      const temporary = physical(process.env.RUNNER_TEMP); assert.ok(!/[\r\n]/.test(temporary));
      appendFileSync(process.env.GITHUB_OUTPUT, `cache_root=${path.join(temporary, 'reader-public-tool-cache')}\ninstall_root=${path.join(temporary, 'privacy-tools')}\nkey=${privacyToolsCacheKey()}\n`);
    } else if (operation === 'verify-modules') {
      assert.ok(directory); verifyGoModuleCache(path.resolve(directory));
      console.log('Fixed public Go modules verified');
    } else {
      assert.equal(operation, 'verify'); assert.ok(directory);
      console.log(JSON.stringify(verifyInstalledPrivacyTools(directory)));
    }
  } catch {
    console.error('Fixed privacy tool installation or cache verification failed.'); process.exitCode = 1;
  }
}
