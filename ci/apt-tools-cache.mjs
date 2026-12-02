import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const HASH = /^[a-f0-9]{64}$/;
const PACKAGE = /^[a-z0-9][a-z0-9+.-]*(?::[a-z0-9][a-z0-9-]*)?(?:=[A-Za-z0-9.+:~_-]+)?$/;
const DEB = /^[a-z0-9][A-Za-z0-9.+:%~_-]*\.deb$/;
const MIRROR_URI = 'mirror+file:/etc/apt/apt-mirrors.txt';
const SAFE = ['-o', 'Acquire::AllowInsecureRepositories=false', '-o', 'Acquire::AllowDowngradeToInsecureRepositories=false', '-o', 'Acquire::AllowWeakRepositories=false', '-o', 'APT::Get::AllowUnauthenticated=false', '-o', 'Acquire::Check-Valid-Until=true', '-o', 'Acquire::https::Verify-Peer=true', '-o', 'Acquire::https::Verify-Host=true', '-o', 'APT::Update::Error-Mode=any'];
const DEFAULT_PATHS = { os: '/etc/os-release', config: '/etc/apt', keyrings: '/usr/share/keyrings', lists: '/var/lib/apt/lists', status: '/var/lib/dpkg/status', updates: '/var/lib/dpkg/updates', apt: '/usr/bin/apt-get', dpkg: '/usr/bin/dpkg', sudo: '/usr/bin/sudo', install: '/usr/bin/install', mktemp: '/usr/bin/mktemp', chmod: '/usr/bin/chmod', rm: '/usr/bin/rm', publicTemp: '/var/tmp', rootUid: 0 };
const sha = value => createHash('sha256').update(value).digest('hex');
const json = value => JSON.stringify(value);
function context({ env = process.env, run = execFileSync, paths = {} } = {}) {
  assert(!env.APT_CONFIG && !env.DPKG_ROOT && !env.DPKG_ADMINDIR, 'APT environment overrides are forbidden');
  assert.equal(env.GITHUB_REPOSITORY, 'lwtlab/reader');
  assert(env.RUNNER_TEMP && env.GITHUB_REPOSITORY && env.GITHUB_SHA && env.GITHUB_RUN_ID && env.GITHUB_RUN_ATTEMPT && env.GITHUB_JOB);
  assert.match(env.GITHUB_SHA, /^[a-f0-9]{40}$/); assert.match(env.GITHUB_JOB, /^[A-Za-z0-9_-]{1,128}$/);
  assert.match(env.GITHUB_RUN_ID, /^[1-9][0-9]*$/); assert.match(env.GITHUB_RUN_ATTEMPT, /^[1-9][0-9]*$/);
  const temp = realpathSync(env.RUNNER_TEMP); assert(!/[\x00-\x1f]/.test(temp)); assert.equal(temp, path.resolve(env.RUNNER_TEMP));
  const p = { ...DEFAULT_PATHS, ...paths };
  const binding = { repository: env.GITHUB_REPOSITORY, sha: env.GITHUB_SHA, run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, job: env.GITHUB_JOB, temporary: temp, helper: sha(readFileSync(SELF)) };
  const invoke = (binary, args) => {
    const options = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30 * 60_000, maxBuffer: 32 * 1024 * 1024, env: { ...env, LC_ALL: 'C', DEBIAN_FRONTEND: 'noninteractive' } };
    if (run !== execFileSync) return run(binary, args, options);
    const log = path.join(temp, 'reader-private-build.log');
    const fd = openSync(log, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const metadata = fstatSync(fd); assert(metadata.isFile() && metadata.nlink === 1 && metadata.uid === process.getuid() && (metadata.mode & 0o777) === 0o600, 'Private APT log must be an independent mode-0600 file');
      appendFileSync(fd, `\n--- public-apt-tool ${path.basename(binary)} ---\n`);
      try {
        const stdout = execFileSync(binary, args, { ...options, stdio: ['ignore', 'pipe', fd] });
        appendFileSync(fd, stdout); return stdout;
      } catch (error) {
        if (typeof error.stdout === 'string' || Buffer.isBuffer(error.stdout)) appendFileSync(fd, error.stdout);
        const detail = { status: error.status ?? null, signal: error.signal ?? null, code: error.code ?? null, error: String(error.message).slice(0, 8192) };
        appendFileSync(fd, `\nAPT tool failure ${json(detail)}\n`); throw error;
      }
    } finally { closeSync(fd); }
  };
  return { env, p, temp, binding, invoke, privileged: (binary, args) => invoke(p.sudo, ['--', binary, ...args]), timings: {} };
}
function ownedDirectory(directory, c, create = false) {
  const resolved = path.resolve(directory); assert(resolved.startsWith(c.temp + path.sep) && !/[\r\n]/.test(resolved));
  if (create) { assert.equal(realpathSync(path.dirname(resolved)), path.dirname(resolved), 'Owned parent cannot redirect'); mkdirSync(resolved, { mode: 0o700 }); chmodSync(resolved, 0o700); }
  assert.equal(realpathSync(resolved), resolved, 'Owned directory cannot redirect');
  const s = lstatSync(resolved); assert(s.isDirectory() && !s.isSymbolicLink());
  return resolved;
}
function bytes(file, expectedSize) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const s = fstatSync(fd); assert(s.isFile() && s.nlink === 1, 'Only independent regular files are accepted');
    if (expectedSize !== undefined) assert.equal(s.size, expectedSize, 'APT cache size mismatch');
    const b = readFileSync(fd); const after = fstatSync(fd); assert.equal(after.size, b.length); assert.equal(after.ino, s.ino); assert.equal(after.mtimeMs, s.mtimeMs); assert.equal(after.ctimeMs, s.ctimeMs);
    return b;
  } finally { closeSync(fd); }
}
function filesUnder(directory, { ignore = [] } = {}) {
  const result = [];
  function walk(folder, prefix) {
    let names;
    try { names = readdirSync(folder).sort(); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    for (const name of names) {
      if (!prefix && ignore.includes(name)) continue;
      const relative = prefix ? `${prefix}/${name}` : name;
      const file = path.join(folder, name), s = lstatSync(file);
      assert(!s.isSymbolicLink(), 'APT inputs cannot redirect');
      if (s.isDirectory()) walk(file, relative);
      else { assert(s.isFile()); result.push([relative, sha(bytes(file))]); }
    }
  }
  walk(directory, ''); return result;
}
function ubuntuHttpUri(raw, base = false) {
  const u = new URL(raw); assert(['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.port && !u.search && !u.hash);
  assert(/^https?:\/\/[a-z0-9.-]+\//.test(raw));
  assert(/^(?:[a-z0-9-]+\.)*archive\.ubuntu\.com$|^(?:security|ports)\.ubuntu\.com$/.test(u.hostname), 'Only Ubuntu public package origins are cached');
  const prefix = u.hostname === 'ports.ubuntu.com' ? '/ubuntu-ports/' : '/ubuntu/';
  if (base) assert.equal(u.pathname, prefix, 'Mirror must use the public Ubuntu archive root');
  else assert(u.pathname.startsWith(prefix + 'pool/'), 'Expected a public Ubuntu package path');
  assert.equal(raw, u.href, 'Ubuntu URI must not normalize hidden path or authority content'); return u;
}
function poolPath(raw) {
  assert(/^pool\/[A-Za-z0-9._+%~:/-]+\.deb$/.test(raw));
  for (const segment of raw.split('/')) { const value = decodeURIComponent(segment); assert(value && value !== '.' && value !== '..' && !/[\/\\%\x00-\x20?#]/.test(value), 'Unsafe logical package path'); }
}
export function parseUbuntuMirrorList(data) {
  assert(data.length > 0 && data.length <= 65_536); const text = data.toString('utf8'); assert.equal(Buffer.from(text).compare(data), 0); assert(!text.includes('\0'));
  const mirrors = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const tab = line.indexOf('\t'), uri = tab < 0 ? line : line.slice(0, tab); ubuntuHttpUri(uri, true);
    const tags = tab < 0 ? [] : line.slice(tab + 1).trim().split(/[ \t]+/).filter(Boolean);
    for (const tag of tags) {
      const m = /^(priority|arch|codename|component|lang|suite|type):([A-Za-z0-9][A-Za-z0-9+_.@-]*)$/.exec(tag); assert(m, 'Unsupported Ubuntu mirror metadata');
      if (m[1] === 'priority') assert(/^(?:0|[1-9][0-9]{0,9})$/.test(m[2]) && Number(m[2]) <= 0xffffffff);
    }
    mirrors.push({ uri, tags });
  }
  assert(mirrors.length > 0 && mirrors.length <= 32); return mirrors;
}
function safeConfiguration(c) {
  const config = filesUnder(c.p.config); let usesMirror = false;
  for (const [relative] of config) {
    const file = path.join(c.p.config, relative);
    if (/^(?:auth\.conf(?:\.d\/.*)?|auth\.conf\.d\/.*)$/.test(relative)) {
      assert(!bytes(file).toString().split('\n').some(line => line.trim() && !line.trim().startsWith('#')), 'Authenticated APT repositories are not public cache inputs');
    }
    if (relative === 'sources.list' || /^sources\.list\.d\/.*\.(?:list|sources)$/.test(relative)) {
      const text = bytes(file).toString().split('\n').filter(line => !line.trim().startsWith('#')).join('\n');
      assert(!/\b(?:trusted|allow-insecure|allow-weak|allow-downgrade-to-insecure|check-valid-until)\s*(?:=|:)/i.test(text), 'Repository authentication overrides are not allowed');
      for (const match of text.matchAll(/signed-by\s*(?:=|:)\s*([^\s\]]+)/ig)) {
        if (match[1] === '-----BEGIN') continue;
        for (const key of match[1].split(',')) { assert(key.startsWith(c.p.keyrings + '/') || key.startsWith(c.p.config + '/')); assert.equal(realpathSync(key), path.resolve(key)); }
      }
      for (const raw of text.matchAll(/https?:\/\/[^\s\]]+/g)) { const u = new URL(raw[0]); assert(!u.username && !u.password && !u.search && !u.hash); }
      for (const match of text.matchAll(/mirror\+file:[^\s\]]+/g)) { assert.equal(match[0], MIRROR_URI, 'Only the hosted Ubuntu mirrorlist is supported'); usesMirror = true; }
      const remainder = text.replaceAll(MIRROR_URI, '');
      assert(!/\b(?:file|copy|cdrom|ftp|mirror(?:\+[A-Za-z]+)?):/i.test(remainder), 'Only public HTTP(S) APT sources and the hosted Ubuntu mirrorlist are supported');
    }
    if (relative === 'apt.conf' || relative.startsWith('apt.conf.d/')) {
      const text = bytes(file).toString();
      assert(!/\b(?:AllowUnauthenticated|AllowInsecureRepositories|AllowDowngradeToInsecureRepositories|AllowWeakRepositories)\b[^;\n]*\b(?:true|yes|1)\b/i.test(text));
      assert(!/\b(?:Check-Valid-Until|Verify-Peer|Verify-Host)\b[^;\n]*\b(?:false|no|0)\b/i.test(text));
      assert(!/\bDir\s*(?:::|\{)/i.test(text), 'APT path overrides are not supported');
    }
  }
  const mirrors = [];
  if (usesMirror) {
    const physical = path.join(c.p.config, 'apt-mirrors.txt'); assert.equal(realpathSync(physical), physical, 'Mirrorlist must be physical within the APT config directory');
    const data = bytes(physical); mirrors.push({ logical: MIRROR_URI, sha256: sha(data), entries: parseUbuntuMirrorList(data) });
  }
  return { config, keyrings: filesUnder(c.p.keyrings), mirrors };
}
function snapshot(c) {
  return { configuration: safeConfiguration(c), indexes: filesUnder(c.p.lists, { ignore: ['lock', 'partial', 'auxfiles'] }), dpkg: { status: sha(bytes(c.p.status)), updates: filesUnder(c.p.updates) } };
}
function packagesChecked(packages) {
  assert(Array.isArray(packages) && packages.length > 0 && packages.length <= 128);
  for (const name of packages) assert(typeof name === 'string' && PACKAGE.test(name), 'Explicit Debian package names only');
  assert.equal(new Set(packages).size, packages.length); return [...packages];
}
export function parseAptUris(text, { mirrors = [] } = {}) {
  const plan = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith("'")) continue;
    const m = /^'([^']+)' ([^ ]+) ([1-9][0-9]*) SHA256:([a-f0-9]{64})$/.exec(line); assert(m, 'Expected SHA256 APT URI record');
    const [, uri, filename, size, hash] = m;
    if (uri.startsWith(MIRROR_URI + '/')) {
      const bound = mirrors.filter(item => item.logical === MIRROR_URI); assert.equal(bound.length, 1, 'Logical Ubuntu mirror URI requires the verified physical list'); assert(HASH.test(bound[0].sha256));
      assert(bound[0].entries.length > 0); for (const entry of bound[0].entries) ubuntuHttpUri(entry.uri, true);
      poolPath(uri.slice(MIRROR_URI.length + 1));
    } else { const u = ubuntuHttpUri(uri); const prefix = u.hostname === 'ports.ubuntu.com' ? '/ubuntu-ports/' : '/ubuntu/'; poolPath(u.pathname.slice(prefix.length)); }
    assert(DEB.test(filename) && !filename.includes('..') && !/%(?:2f|5c|00)/i.test(filename));
    const count = Number(size); assert(Number.isSafeInteger(count) && count <= 512 * 1024 * 1024);
    plan.push({ uri, filename, bytes: count, sha256: hash });
  }
  plan.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0); assert(plan.length <= 1024);
  assert.equal(new Set(plan.map(item => item.filename)).size, plan.length);
  assert(plan.reduce((sum, item) => sum + item.bytes, 0) <= 2 * 1024 ** 3); return plan;
}
const policyChecked = policy => { assert.deepEqual(Object.keys(policy), ['noInstallRecommends']); assert.equal(typeof policy.noInstallRecommends, 'boolean'); return policy; };
const profileKey = (packages, policy) => sha(json({ packages, policy: policyChecked(policy) }));
export function aptRequestProfileKey(packages, noInstallRecommends = false) { packagesChecked(packages); return profileKey(packages, { noInstallRecommends }); }
const requestArgs = record => ['--yes', '--no-remove', ...(policyChecked(record.policy).noInstallRecommends ? ['--no-install-recommends'] : []), 'install', ...record.packages];
const archiveArgs = directory => ['-o', `Dir::Cache::archives=${directory}/`, '-o', 'APT::Keep-Downloaded-Packages=true'];
function planArchive(directory) {
  for (const name of readdirSync(directory)) {
    assert(['lock', 'partial'].includes(name), 'Plan archive may contain only APT runtime entries');
    const s = lstatSync(path.join(directory, name)); assert(!s.isSymbolicLink());
    if (name === 'lock') assert(s.isFile() && s.nlink === 1 && s.size === 0); else assert(s.isDirectory());
  }
}
function resolve(c, record, empty) {
  planArchive(empty);
  const result = parseAptUris(c.privileged(c.p.apt, [...SAFE, ...archiveArgs(empty), '--print-uris', '-o', 'Acquire::ForceHash=SHA256', ...requestArgs(record)]), { mirrors: record.snapshot.configuration.mirrors });
  planArchive(empty); return result;
}
function timed(c, name, operation) { const start = performance.now(); try { return operation(); } catch (error) { error.aptStage = name; throw error; } finally { c.timings[name] = Math.round(performance.now() - start); } }
function stateFile(state) { return path.join(state, 'apt-state.json'); }
function save(state, record) { writeFileSync(stateFile(state), json(record) + '\n', { mode: 0o600 }); }
function output(file, values) { if (file) for (const [key, value] of Object.entries(values)) { assert(!/[\r\n]/.test(String(value))); appendFileSync(file, `${key}=${value}\n`); } }
// A cache holds untrusted public bytes, not an installed host or repository trust receipt.
// Fresh authentication/configuration snapshots remain mandatory per-job checks.
function identity(record) { return { schemaVersion: 1, helper: record.binding.helper, os: record.os, arch: record.arch, apt: record.apt, packages: record.packages, policy: record.policy, profileKey: record.profileKey, options: ['--yes', '--no-remove'], plan: record.plan }; }
export function planAptTools({ state, packages, noInstallRecommends = false, output: out, ...options }) {
  const c = context(options); assert.equal(typeof noInstallRecommends, 'boolean'); packages = packagesChecked(packages); const policy = policyChecked({ noInstallRecommends }); state = ownedDirectory(state, c, true);
  const empty = path.join(state, 'plan-archives'); mkdirSync(empty, { mode: 0o755 });
  const osText = readFileSync(c.p.os, 'utf8'); assert(/^ID=ubuntu$/m.test(osText) && /^VERSION_ID="?24\.04"?$/m.test(osText), 'Ubuntu 24.04 only');
  const arch = c.invoke(c.p.dpkg, ['--print-architecture']).trim(); assert(['amd64', 'arm64'].includes(arch));
  const apt = c.invoke(c.p.apt, ['--version']).split('\n')[0]; assert(/^apt [0-9][A-Za-z0-9.+~_-]* \((?:amd64|arm64)\)$/.test(apt));
  const before = safeConfiguration(c);
  timed(c, 'updateMs', () => c.privileged(c.p.apt, [...SAFE, 'update']));
  assert.deepEqual(safeConfiguration(c), before, 'APT configuration changed during update');
  const record = { schemaVersion: 1, kind: 'reader-public-apt-download-plan', phase: 'planned', state, binding: c.binding, os: { id: 'ubuntu', version: '24.04' }, arch, apt, packages, policy, profileKey: profileKey(packages, policy), snapshot: snapshot(c), image: { os: c.env.ImageOS ?? '', version: c.env.ImageVersion ?? '' } };
  record.plan = timed(c, 'resolveMs', () => resolve(c, record, empty));
  assert.deepEqual(snapshot(c), record.snapshot, 'APT state changed during planning');
  record.key = `reader-public-apt-v1-${arch}-${sha(json(identity(record)))}`; record.planSha256 = sha(json(record.plan)); record.timings = c.timings; save(state, record);
  output(out, { key: record.key, state, cache_dir: path.join(state, 'cache-debs'), plan_sha256: record.planSha256, profile_key: record.profileKey });
  return { status: 'PASS', phase: record.phase, key: record.key, identityDigests: { transportSha256: sha(json(identity(record))), configurationSha256: sha(json(record.snapshot.configuration)), helperSha256: record.binding.helper }, packages, profileKey: record.profileKey, planSha256: record.planSha256, timings: c.timings };
}
export function verifyFreshAptState(state, options = {}) {
  const c = context(options); state = ownedDirectory(state, c);
  const record = JSON.parse(bytes(stateFile(state)));
  assert.equal(record.schemaVersion, 1); assert.equal(record.kind, 'reader-public-apt-download-plan'); assert(['planned', 'installed'].includes(record.phase));
  assert.equal(record.state, state, 'APT state path changed');
  assert.deepEqual(record.binding, c.binding, 'APT state belongs to another helper/job/attempt'); packagesChecked(record.packages);
  assert.equal(record.key, `reader-public-apt-v1-${record.arch}-${sha(json(identity(record)))}`);
  assert.equal(record.profileKey, profileKey(record.packages, record.policy), 'APT request policy drifted');
  assert.equal(record.planSha256, sha(json(record.plan))); assert(HASH.test(record.planSha256));
  assert.deepEqual(snapshot(c), record.snapshot, 'APT indexes, configuration or dpkg state drifted');
  const actual = resolve(c, record, path.join(state, 'plan-archives'));
  assert.deepEqual(actual, record.phase === 'planned' ? record.plan : [], 'APT selected download closure changed');
  assert.deepEqual(snapshot(c), record.snapshot, 'APT state changed while verifying');
  return { status: 'PASS', phase: record.phase, key: record.key, packages: record.packages, profileKey: record.profileKey, planSha256: record.planSha256 };
}
function debFiles(directory, plan, { permitMissing = false, rootUid, allowAptRuntime = false } = {}) {
  const wanted = new Map(plan.map(item => [item.filename, item])); const found = [];
  for (const name of readdirSync(directory).sort()) {
    if (allowAptRuntime && ['lock', 'partial'].includes(name)) { const s = lstatSync(path.join(directory, name)); assert(!s.isSymbolicLink()); if (name === 'lock') assert(s.isFile() && s.nlink === 1 && s.size === 0); else assert(s.isDirectory()); continue; }
    const item = wanted.get(name); assert(item && DEB.test(name), 'Unexpected APT cache member');
    const filename = path.join(directory, name), data = bytes(filename, item.bytes);
    if (rootUid !== undefined) { const s = lstatSync(filename); assert.equal(s.uid, rootUid, 'Fresh APT archive must be root-owned'); assert.equal(s.mode & 0o777, 0o644, 'Fresh root APT files must be mode 0644'); }
    assert.equal(data.length, item.bytes, 'APT cache size mismatch'); assert.equal(sha(data), item.sha256, 'APT cache SHA256 mismatch'); found.push([item, data]);
  }
  if (!permitMissing) assert.equal(found.length, plan.length, 'Incomplete exact APT cache'); return found;
}
function withPublicArchive(c, operation) {
  const parent = path.resolve(c.p.publicTemp); assert.equal(realpathSync(parent), parent, 'Public archive parent cannot redirect');
  let ancestor = parent;
  while (true) { assert((statSync(ancestor).mode & 0o001) !== 0, 'APT sandbox must traverse public archive parents'); const next = path.dirname(ancestor); if (next === ancestor) break; ancestor = next; }
  const namespace = c.privileged(c.p.mktemp, ['-d', '--', path.join(parent, 'reader-public-apt.XXXXXXXXXX')]).trim();
  assert.equal(path.dirname(namespace), parent); assert(/^reader-public-apt\.[A-Za-z0-9]{10}$/.test(path.basename(namespace))); assert.equal(realpathSync(namespace), namespace);
  const original = lstatSync(namespace); assert(original.isDirectory() && !original.isSymbolicLink() && original.uid === c.p.rootUid && (original.mode & 0o777) === 0o700, 'Fresh root-owned public archive namespace required');
  let failure;
  try {
    c.privileged(c.p.chmod, ['0755', '--', namespace]);
    const current = lstatSync(namespace); assert.equal(current.ino, original.ino); assert.equal(current.dev, original.dev); assert.equal(current.uid, c.p.rootUid); assert.equal(current.mode & 0o777, 0o755);
    const archive = path.join(namespace, 'archives');
    c.privileged(c.p.install, ['-d', '-o', 'root', '-g', 'root', '-m', '0755', archive]);
    assert.equal(realpathSync(archive), archive); const created = lstatSync(archive); assert(created.isDirectory() && created.uid === c.p.rootUid && (created.mode & 0o777) === 0o755);
    return operation(archive);
  } catch (error) { failure = error; throw error; }
  finally {
    try {
      timed(c, 'cleanupMs', () => {
        const current = lstatSync(namespace); assert.equal(realpathSync(namespace), namespace); assert(current.isDirectory() && !current.isSymbolicLink()); assert.equal(current.ino, original.ino); assert.equal(current.dev, original.dev); assert.equal(current.uid, c.p.rootUid);
        c.privileged(c.p.rm, ['-rf', '--', namespace]);
        assert.throws(() => lstatSync(namespace), error => error.code === 'ENOENT', 'Owned public archive cleanup must complete');
      });
    } catch (cleanupError) { if (failure) { failure.cause ??= cleanupError; } else throw cleanupError; }
  }
}
export function installAptTools({ state, cacheDir, output: out, ...options }) {
  assert(!Object.hasOwn(options, 'noInstallRecommends'), 'Install policy comes only from the original plan');
  const c = context(options); state = ownedDirectory(state, c); verifyFreshAptState(state, options);
  const record = JSON.parse(bytes(stateFile(state))); assert.equal(record.phase, 'planned', 'APT state is single-use for installation');
  cacheDir ??= path.join(state, 'cache-debs');
  try { lstatSync(cacheDir); } catch (e) { if (e.code !== 'ENOENT') throw e; assert.equal(realpathSync(path.dirname(cacheDir)), path.resolve(path.dirname(cacheDir))); mkdirSync(cacheDir, { mode: 0o700 }); }
  cacheDir = ownedDirectory(cacheDir, c); assert(![state, path.join(state, 'plan-archives'), path.join(state, 'archives')].includes(cacheDir));
  const cached = timed(c, 'restoreVerifyMs', () => debFiles(cacheDir, record.plan, { permitMissing: readdirSync(cacheDir).length === 0 }));
  const { verified, after } = withPublicArchive(c, archive => {
  timed(c, 'copyMs', () => { for (const [item, data] of cached) {
    const stage = path.join(state, `verified-${item.filename}`); writeFileSync(stage, data, { flag: 'wx', mode: 0o600 });
    c.privileged(c.p.install, ['-o', 'root', '-g', 'root', '-m', '0644', stage, path.join(archive, item.filename)]);
  } });
  debFiles(archive, record.plan, { permitMissing: cached.length === 0, rootUid: c.p.rootUid });
  timed(c, 'downloadMs', () => c.privileged(c.p.apt, [...SAFE, ...archiveArgs(archive), '--download-only', ...requestArgs(record)]));
  // APT owns these runtime entries; they never enter the saved cache.
  const entries = readdirSync(archive); for (const name of entries.filter(name => ['lock', 'partial'].includes(name))) {
    const file = path.join(archive, name), s = lstatSync(file); assert(!s.isSymbolicLink());
    if (name === 'partial') assert(s.isDirectory()); else assert(s.isFile());
  }
  const selected = path.join(state, 'downloaded-debs'); mkdirSync(selected, { mode: 0o700 });
  for (const name of entries.filter(name => !['lock', 'partial'].includes(name))) {
    assert(DEB.test(name)); const data = bytes(path.join(archive, name)); writeFileSync(path.join(selected, name), data, { flag: 'wx', mode: 0o600 });
  }
  const verified = timed(c, 'downloadVerifyMs', () => debFiles(selected, record.plan));
  // APT may have downloaded as _apt. Rebuild from the exact verified bytes so
  // that its sandbox user cannot alter any final file before installation.
  timed(c, 'rootImportMs', () => {
    for (const [item, data] of verified) {
      const stage = path.join(state, `root-import-${item.filename}`); writeFileSync(stage, data, { flag: 'wx', mode: 0o600 });
      c.privileged(c.p.install, ['-o', 'root', '-g', 'root', '-m', '0644', stage, path.join(archive, item.filename)]);
    }
    debFiles(archive, record.plan, { rootUid: c.p.rootUid, allowAptRuntime: true });
  });
  verifyFreshAptState(state, options);
  timed(c, 'installMs', () => c.privileged(c.p.apt, [...SAFE, ...archiveArgs(archive), ...requestArgs(record)]));
  const after = snapshot(c); assert.deepEqual(after.configuration, record.snapshot.configuration); assert.deepEqual(after.indexes, record.snapshot.indexes);
  assert.deepEqual(resolve(c, record, path.join(state, 'plan-archives')), [], 'APT did not satisfy the original package request');
  return { verified, after };
  });
  for (const [item, data] of verified) if (!cached.length) writeFileSync(path.join(cacheDir, item.filename), data, { flag: 'wx', mode: 0o600 });
  debFiles(cacheDir, record.plan);
  record.phase = 'installed'; record.snapshot = after; record.timings = { ...record.timings, ...c.timings }; record.cache = { status: cached.length ? 'HIT' : 'MISS', files: verified.length, restoredBytes: cached.reduce((n, [item]) => n + item.bytes, 0), downloadedBytes: cached.length ? 0 : record.plan.reduce((n, item) => n + item.bytes, 0) }; save(state, record);
  verifyFreshAptState(state, options);
  output(out, { status: record.cache.status, cache_dir: cacheDir, download_bytes: record.cache.downloadedBytes });
  return { status: 'PASS', phase: record.phase, key: record.key, cache: record.cache, timings: record.timings };
}
function retainCliFailure(error) {
  try {
    const c = context(); const file = path.join(c.temp, 'reader-private-build.log');
    const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const s = fstatSync(fd); assert(s.isFile() && s.nlink === 1 && s.uid === process.getuid() && (s.mode & 0o777) === 0o600);
      const details = []; let current = error;
      for (let i = 0; current && i < 4; i++, current = current.cause) details.push(String(current.stack ?? current).slice(0, 8192));
      appendFileSync(fd, `\nAPT helper contract failure\n${details.join('\nCaused by: ')}\n`);
    } finally { closeSync(fd); }
  } catch { /* Invalid environments or unsafe diagnostic paths receive no private write. */ }
}
if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  try {
    const [command, ...args] = process.argv.slice(2), flags = {};
    for (let i = 0; i < args.length; i++) {
      assert(['--state', '--cache-dir', '--packages-json', '--output', '--no-install-recommends'].includes(args[i]) && !Object.hasOwn(flags, args[i]));
      if (args[i] === '--no-install-recommends') flags[args[i]] = true;
      else { assert(i + 1 < args.length); const key = args[i]; flags[key] = args[++i]; }
    }
    assert(flags['--state']);
    let result;
    if (command === 'plan') { assert(flags['--packages-json'] && !flags['--cache-dir']); result = planAptTools({ state: flags['--state'], packages: JSON.parse(bytes(flags['--packages-json'])), noInstallRecommends: flags['--no-install-recommends'] ?? false, output: flags['--output'] }); }
    else { assert.equal(command, 'install'); assert(!flags['--packages-json'] && !flags['--no-install-recommends']); result = installAptTools({ state: flags['--state'], cacheDir: flags['--cache-dir'], output: flags['--output'] }); }
    console.log(json(result));
  } catch (error) { retainCliFailure(error); const stages = ['updateMs', 'resolveMs', 'restoreVerifyMs', 'copyMs', 'downloadMs', 'downloadVerifyMs', 'rootImportMs', 'installMs', 'cleanupMs']; console.error(json({ status: 'REJECTED', stage: stages.includes(error.aptStage) ? error.aptStage : 'CONTRACT', reason: 'Public APT cache preparation rejected' })); process.exitCode = 1; }
}
