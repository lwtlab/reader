import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { PRIVACY_TOOLS, privacyToolsCacheKey, verifyGoBuildInfo, verifyGoModuleCache, verifyInstalledPrivacyTools } from './privacy-tools-cache.mjs';

const info = (platform = process.platform, arch = process.arch) => `authored-tool: go1.25.0\n\tpath\t${PRIVACY_TOOLS.module}\n\tmod\t${PRIVACY_TOOLS.module}\tv8.30.1\t${PRIVACY_TOOLS.moduleSum}\n\tbuild\tGOOS=${platform === 'win32' ? 'windows' : platform}\n\tbuild\tGOARCH=${arch === 'x64' ? 'amd64' : arch}\n\tbuild\tCGO_ENABLED=0\n\tbuild\t-trimpath=true\n`;
function fixture(t) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'privacy-tools-cache-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tool = path.join(root, 'tools'); mkdirSync(tool);
  const lockBytes = readFileSync(new URL('./privacy-tools/package-lock.json', import.meta.url));
  const lock = JSON.parse(lockBytes);
  writeFileSync(path.join(tool, 'package-lock.json'), lockBytes);
  writeFileSync(path.join(tool, 'package.json'), readFileSync(new URL('./privacy-tools/package.json', import.meta.url)));
  mkdirSync(path.join(tool, 'bin'));
  const binary = path.join(tool, 'bin', process.platform === 'win32' ? 'gitleaks.exe' : 'gitleaks'); writeFileSync(binary, 'authored binary metadata fixture');
  for (const [name, value] of Object.entries(lock.packages)) if (name) {
    const folder = path.join(tool, name); mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ version: value.version, main: 'index.js' }));
    writeFileSync(path.join(folder, 'index.js'), 'module.exports={listPackage(){},extractFile(){}};');
  }
  const run = (command) => command === 'go' ? info() : '8.30.1\n';
  return { root, tool, lock, run, verify: () => verifyInstalledPrivacyTools(tool, { run }) };
}

test('cache key binds exact host, Node/Go/tool versions, dependency locks and preparation contract', () => {
  const base = privacyToolsCacheKey();
  assert.match(base, /node24\.22\.0-go1\.25\.0-gitleaks8\.30\.1-asar3\.4\.1-[a-f0-9]{64}$/);
  assert.notEqual(base, privacyToolsCacheKey({ platform: process.platform === 'linux' ? 'darwin' : 'linux' }));
  assert.notEqual(base, privacyToolsCacheKey({ arch: process.arch === 'x64' ? 'arm64' : 'x64' }));
  assert.throws(() => privacyToolsCacheKey({ node: '24.21.0' }));
  assert.throws(() => privacyToolsCacheKey({ platform: 'foreign' }));
  const names = ['privacy-tools/package.json', 'privacy-tools/package-lock.json', 'privacy-tools/go.mod', 'privacy-tools/go.sum', 'privacy-tools-cache.mjs', '../.github/actions/privacy-tools/action.yml'];
  const files = names.map(name => [name, readFileSync(new URL(name, import.meta.url))]);
  assert.equal(privacyToolsCacheKey({}, files), base);
  for (let i = 0; i < files.length; i++) {
    const changed = files.map(([name, bytes], at) => [name, at === i ? Buffer.concat([bytes, Buffer.from('\nAUTHORED CONTRACT CHANGE')]) : bytes]);
    assert.notEqual(privacyToolsCacheKey({}, changed), base);
  }
});

for (const [platform, arch] of [['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'x64'], ['win32', 'x64']]) {
  test(`${platform}-${arch}: fresh scanner must bind its real Go toolchain, module sum and native host`, () => {
    const valid = info(platform, arch); assert.equal(verifyGoBuildInfo(valid, { platform, arch }), true);
    for (const changed of [valid.replace('go1.25.0', 'go1.25.1'), valid.replace('v8.30.1', '(devel)'), valid.replace(PRIVACY_TOOLS.moduleSum, 'h1:AUTHORED-WRONG-SUM'), valid.replace('CGO_ENABLED=0', 'CGO_ENABLED=1'), valid.replace('-trimpath=true', '-trimpath=false'), `${valid}\t=>\tattacker.example/module\tv1.0.0\n`]) assert.throws(() => verifyGoBuildInfo(changed, { platform, arch }));
    assert.throws(() => verifyGoBuildInfo(valid, { platform: 'foreign', arch }));
  });
}

test('fresh exact ASAR dependency installation passes with no cached installed directory', t => {
  const f = fixture(t); assert.deepEqual(f.verify(), { status: 'PASS', gitleaks: '8.30.1', asar: '3.4.1', packages: Object.keys(f.lock.packages).length - 1 });
});

test('changed/extra dependencies, redirected modules, changed locks and bad scanner output fail closed', t => {
  for (const change of ['version', 'extra', 'link', 'lock', 'binary', 'go-info']) {
    const f = fixture(t);
    if (change === 'version') writeFileSync(path.join(f.tool, 'node_modules/@electron/asar/package.json'), '{"version":"3.4.0"}');
    if (change === 'extra') { mkdirSync(path.join(f.tool, 'node_modules/extra')); writeFileSync(path.join(f.tool, 'node_modules/extra/package.json'), '{"version":"1.0.0"}'); }
    if (change === 'link') {
      const original = path.join(f.tool, 'node_modules/@electron/asar'), moved = path.join(f.root, 'moved-asar'); renameSync(original, moved);
      symlinkSync(moved, original, process.platform === 'win32' ? 'junction' : 'dir');
    }
    if (change === 'lock') writeFileSync(path.join(f.tool, 'package-lock.json'), '{}');
    const run = change === 'binary' ? () => '8.30.0\n' : change === 'go-info' ? command => command === 'go' ? info().replace('go1.25.0', 'go1.24.11') : '8.30.1\n' : f.run;
    assert.throws(() => verifyInstalledPrivacyTools(f.tool, { run }));
  }
});

test('real authored Go module has cold and offline warm installs, but modified cache source is rejected', t => {
  if (spawnSync('go', ['version'], { encoding: 'utf8' }).status !== 0) return t.skip('Actual Go compiler unavailable on this optional test host');
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'privacy-cache-go-')));
  const proxy = path.join(root, 'proxy'), context = path.join(root, 'context'), locked = path.join(root, 'locked');
  mkdirSync(context); mkdirSync(locked);
  const module = 'example.test/reader-cache-fixture', version = 'v1.0.0';
  const endpoint = path.join(proxy, module, '@v'); mkdirSync(endpoint, { recursive: true });
  const mod = `module ${module}\n\ngo 1.20\n`, main = 'package main\nimport "fmt"\nfunc main(){fmt.Println("AUTHORED CACHE TOOL")}\n';
  writeFileSync(path.join(endpoint, `${version}.mod`), mod);
  writeFileSync(path.join(endpoint, `${version}.info`), JSON.stringify({ Version: version, Time: '2026-01-01T00:00:00Z' }));
  writeFileSync(path.join(endpoint, 'list'), `${version}\n`);
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', 'import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"x") as z:\n for name,data in json.loads(sys.argv[2]): z.writestr(name,data)', path.join(endpoint, `${version}.zip`), JSON.stringify([[`${module}@${version}/go.mod`, mod], [`${module}@${version}/cmd/tool/main.go`, main]])], { stdio: 'pipe' });
  writeFileSync(path.join(context, 'go.mod'), `module example.test/cache-verification\n\ngo 1.20\n\nrequire ${module} ${version}\n`);
  const env = { ...process.env, GOTOOLCHAIN: 'local', GOWORK: 'off', GOFLAGS: '', GOSUMDB: 'off', GOPRIVATE: '', GONOSUMDB: '', CGO_ENABLED: '0',
    GOPROXY: pathToFileURL(proxy).href, GOMODCACHE: path.join(root, 'cache/mod'), GOCACHE: path.join(root, 'cache/build'), GOBIN: path.join(root, 'first/bin') };
  t.after(() => { try { execFileSync('go', ['clean', '-modcache'], { env, stdio: 'pipe', timeout: 30_000 }); } finally { rmSync(root, { recursive: true, force: true }); } });
  const run = (args, override = {}) => execFileSync('go', args, { cwd: context, env: { ...env, ...override }, encoding: 'utf8', stdio: 'pipe', timeout: 120_000 });
  run(['mod', 'download', 'all']);
  cpSync(path.join(context, 'go.mod'), path.join(locked, 'go.mod')); cpSync(path.join(context, 'go.sum'), path.join(locked, 'go.sum'));
  assert.equal(verifyGoModuleCache(context, { lockDirectory: locked, env }), true);
  run(['install', '-mod=readonly', '-trimpath', `${module}/cmd/tool`]);
  const name = process.platform === 'win32' ? 'tool.exe' : 'tool';
  const first = readFileSync(path.join(env.GOBIN, name));
  const warm = { GOPROXY: 'off', GOBIN: path.join(root, 'second/bin') };
  assert.equal(verifyGoModuleCache(context, { lockDirectory: locked, env: { ...env, ...warm } }), true);
  run(['install', '-mod=readonly', '-trimpath', `${module}/cmd/tool`], warm);
  assert.equal(createHash('sha256').update(readFileSync(path.join(warm.GOBIN, name))).digest('hex'), createHash('sha256').update(first).digest('hex'));
  assert.equal(execFileSync(path.join(warm.GOBIN, name), { encoding: 'utf8' }).trim(), 'AUTHORED CACHE TOOL');
  const cachedSource = path.join(env.GOMODCACHE, `${module}@${version}/cmd/tool/main.go`);
  chmodSync(cachedSource, 0o600); writeFileSync(cachedSource, `${main}// AUTHORED CACHE CORRUPTION\n`);
  assert.throws(() => verifyGoModuleCache(context, { lockDirectory: locked, env: { ...env, ...warm } }));
});

test('cache action always reinstalls fixed tools and preserves original system archive tools', () => {
  const action = readFileSync(new URL('../.github/actions/privacy-tools/action.yml', import.meta.url), 'utf8');
  assert.match(action, /actions\/cache\/restore@v4/); assert.match(action, /actions\/cache\/save@v4/);
  assert.doesNotMatch(action, /restore-keys:|cache-hit[^\n]*==|pull_request_target/);
  assert.match(action, /go mod download all/); assert.match(action, /privacy-tools-cache\.mjs verify-modules/);
  assert.match(action, /go install -mod=readonly -trimpath.*version\.Version=8\.30\.1.*gitleaks\/v8/);
  assert.match(action, /npm ci .*--cache .*--ignore-scripts/); assert.match(action, /privacy-tools-cache\.mjs verify /);
  assert.ok(action.indexOf('privacy-tools-cache.mjs verify ') < action.indexOf('uses: actions/cache/save@v4'));
  assert.match(action, /brew install sevenzip squashfs/); assert.match(action, /apt-get install -y 7zip squashfs-tools/);
  assert.match(action, /C:\\Program Files\\7-Zip/);
});
