import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { constants, copyFileSync, lstatSync, mkdirSync, openSync, closeSync, fstatSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync, chmodSync, mkdtempSync, rmSync, statfsSync, renameSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { hostname } from 'node:os';
import { scanReleasePrivacy, scannerVersion } from './release-privacy.mjs';

const root = path.resolve(import.meta.dirname, '..');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const loadedFiles = ['scripts/release-privacy.mjs', 'scripts/release/privacy-public-data.json', 'scripts/release/hermes-strings.mjs'];
const loadedContracts = loadedFiles.map(file => digest(readFileSync(path.join(root, file))));
const json = value => JSON.stringify(value, null, 2) + '\n';
function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') { assert(Number.isFinite(value)); return value; }
  if (Array.isArray(value)) return value.map(canonical);
  assert(value && Object.getPrototypeOf(value) === Object.prototype, 'Plain transaction identity required');
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}
const sameStat = (a, b) => ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => a[key] === b[key]);
function regular(file) { const s = lstatSync(file); assert(s.isFile() && !s.isSymbolicLink(), 'Regular non-symlink file required'); return s; }
function directory(file) {
  try { mkdirSync(file, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const s = lstatSync(file); assert(s.isDirectory() && !s.isSymbolicLink(), 'Regular transaction directory required');
}
function smallJson(file) {
  const s = regular(file); assert(s.size <= 16 * 1024 * 1024);
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { assert(sameStat(s, fstatSync(fd))); const b = readFileSync(fd); assert(sameStat(s, fstatSync(fd)) && sameStat(s, regular(file))); return { bytes: b, value: JSON.parse(b) }; }
  finally { closeSync(fd); }
}
async function fileIdentity(file) {
  const before = regular(file), handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const fdBefore = await handle.stat(); assert(sameStat(before, fdBefore), 'File replaced before read');
    const hash = createHash('sha256'); for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    assert(sameStat(fdBefore, await handle.stat()) && sameStat(fdBefore, regular(file)), 'File changed during read');
    return { bytes: fdBefore.size, sha256: hash.digest('hex') };
  } finally { await handle.close(); }
}
function absent(file) {
  try { lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  assert.fail('Refusing to overwrite an occupied staging target');
}
const unsupportedClone = error => ['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(error.code);
function nativeClone(source, target) {
  if (process.platform === 'darwin') {
    const result = spawnSync('/bin/cp', ['-c', '-n', source, target], { encoding: 'utf8', timeout: 30000, maxBuffer: 65536, env: { ...process.env, LC_ALL: 'C' } });
    if (result.error) throw result.error;
    if (result.status !== 0 || result.signal) {
      const error = new Error('Native staging clone failed');
      if (/operation not supported|not supported|cross-device link|function not implemented/i.test(result.stderr)) error.code = 'ENOTSUP';
      throw error;
    }
    return;
  }
  if (process.platform === 'linux' && constants.COPYFILE_FICLONE_FORCE !== undefined) {
    copyFileSync(source, target, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL); return;
  }
  const error = new Error('Native staging clone unsupported'); error.code = 'ENOTSUP'; throw error;
}

/** Probe the actual target volume; a constant or successful ordinary copy is not clone evidence. */
export function cloneOrCopy(source, target, { clone = nativeClone, availableBytes = dir => { const s = statfsSync(dir, { bigint: true }); return s.bavail * s.bsize; } } = {}) {
  const before = regular(source); absent(target);
  const parent = path.dirname(target), probe = mkdtempSync(path.join(parent, '.reader-clone-probe-'));
  let cloneSupported = false;
  try {
    const original = path.join(probe, 'original'), candidate = path.join(probe, 'candidate'), bytes = Buffer.from('Reader authored clone capability probe.\n');
    writeFileSync(original, bytes, { flag: 'wx', mode: 0o600 }); const originalStat = regular(original);
    try {
      clone(original, candidate);
      const copied = regular(candidate);
      assert(!(copied.dev === originalStat.dev && copied.ino === originalStat.ino), 'Hardlinks are not staging copies');
      assert(readFileSync(candidate).equals(bytes) && readFileSync(original).equals(bytes), 'Clone probe changed bytes');
      assert(sameStat(originalStat, regular(original)), 'Clone probe changed source'); cloneSupported = true;
    } catch (error) { if (!unsupportedClone(error)) throw error; }
  } finally { rmSync(probe, { recursive: true, force: true }); }
  if (cloneSupported) {
    try { clone(source, target); }
    catch (error) { if (!unsupportedClone(error)) throw error; absent(target); cloneSupported = false; }
  }
  if (!cloneSupported) {
    const reserve = 16n * 1024n * 1024n;
    assert(BigInt(availableBytes(parent)) >= BigInt(before.size) + reserve, 'Insufficient free space for a regular staging copy');
    copyFileSync(source, target, constants.COPYFILE_EXCL);
  }
  const staged = regular(target);
  assert(!(staged.dev === before.dev && staged.ino === before.ino), 'Hardlinks are not staging copies');
  assert(sameStat(before, regular(source)), 'Source changed while staging');
  return { method: cloneSupported ? 'clone' : 'copy' };
}

function nameOnly(name) { assert(typeof name === 'string' && name && path.basename(name) === name && !/[\\\r\n\0]/.test(name) && name !== '.' && name !== '..'); return name; }
function writeNew(file, value) { writeFileSync(file, json(value), { flag: 'wx', mode: 0o600 }); }
function executable(command) {
  if (path.isAbsolute(command) || command.includes(path.sep)) return realpathSync(command);
  const extensions = process.platform === 'win32' ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD').split(';')] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) for (const ext of extensions) {
    try { const file = realpathSync(path.join(dir, command + ext)); if (regular(file)) return file; } catch {}
  }
  throw new Error('Required privacy tool unavailable');
}
function version(command, args) { const r = spawnSync(command, args, { encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 }); assert(!r.error && !r.signal && r.status === 0, 'Privacy tool identity unavailable'); return r.stdout.trim(); }
function asarPackage(projectDir) {
  const req = createRequire(path.join(projectDir, 'package.json'));
  let entry;
  try { entry = req.resolve('@electron/asar'); }
  catch {
    let builder; try { builder = req.resolve('app-builder-lib'); } catch { builder = createRequire(req.resolve('electron-builder')).resolve('app-builder-lib'); }
    entry = createRequire(builder).resolve('@electron/asar');
  }
  let dir = path.dirname(entry);
  while (true) {
    try { const pkg = smallJson(path.join(dir, 'package.json')).value; if (pkg.name === '@electron/asar') return { entry, dir, version: pkg.version }; } catch {}
    const parent = path.dirname(dir); assert(parent !== dir, 'ASAR package identity unavailable'); dir = parent;
  }
}
function packageFiles(dir) {
  const files = [];
  for (const name of readdirSync(dir).sort()) {
    if (name === 'node_modules') continue;
    const file = path.join(dir, name), s = lstatSync(file);
    assert(!s.isSymbolicLink(), 'ASAR package symlink unsupported');
    if (s.isDirectory()) files.push(...packageFiles(file)); else if (s.isFile()) files.push(file); else assert.fail('ASAR package non-regular entry');
  }
  return files;
}
async function asarClosure(asar) {
  const seen = new Set(), rows = [];
  async function visit(dir) {
    dir = realpathSync(dir); if (seen.has(dir)) return; seen.add(dir);
    const pkg = smallJson(path.join(dir, 'package.json')).value;
    rows.push({ name: pkg.name, version: pkg.version, files: await Promise.all(packageFiles(dir).map(async file => ({ name: path.relative(dir, file), ...await fileIdentity(file) }))) });
    const req = createRequire(path.join(dir, 'package.json'));
    for (const name of Object.keys(pkg.dependencies ?? {}).sort()) {
      let entry; try { entry = req.resolve(name + '/package.json'); } catch { entry = req.resolve(name); }
      let parent = path.dirname(entry);
      while (true) {
        try { if (smallJson(path.join(parent, 'package.json')).value.name === name) break; } catch {}
        const next = path.dirname(parent); assert(next !== parent, 'ASAR dependency identity unavailable'); parent = next;
      }
      await visit(parent);
    }
  }
  await visit(asar.dir); return rows;
}
async function auditContext(options) {
  for (const [i, file] of loadedFiles.entries()) assert.equal(digest(readFileSync(path.join(root, file))), loadedContracts[i], 'Loaded scanner contract changed; restart with current tools');
  const projectDir = realpathSync(options.projectDir ?? path.resolve(root, '../../apps/reader'));
  const gitleaks = executable(options.gitleaks ?? 'gitleaks'), sevenZip = executable(options.sevenZip ?? (process.platform === 'win32' ? '7z' : '7zz'));
  const gitleaksVersion = version(gitleaks, ['version']); assert.equal(gitleaksVersion.replace(/^v/, ''), scannerVersion);
  const sevenZipOutput = version(sevenZip, ['i']); assert(/7-Zip|p7zip/i.test(sevenZipOutput), '7-Zip identity unavailable');
  const asar = asarPackage(projectDir), asarFiles = await asarClosure(asar);
  const policyPaths = ['scripts/release-privacy.mjs', 'scripts/release/privacy-gitleaks.toml', 'scripts/release/privacy-public-data.json', 'scripts/release/hermes-strings.mjs'];
  const policyBytes = policyPaths.map(file => readFileSync(path.join(root, file)));
  const hash = createHash('sha256'); for (const bytes of policyBytes) hash.update(bytes);
  return { profile: options.profile ?? 'generic', plainFile: options.plainFile ?? false,
    scanner: { gitleaks: scannerVersion, policySha256: hash.digest('hex') },
    node: process.version, platform: process.platform, arch: process.arch,
    contracts: policyPaths.map((name, i) => ({ name, sha256: digest(policyBytes[i]) })),
    wrapperSha256: digest(readFileSync(import.meta.filename)),
    gitleaks: { ...await fileIdentity(gitleaks), version: gitleaksVersion },
    sevenZip: { ...await fileIdentity(sevenZip), versionOutputSha256: digest(sevenZipOutput) },
    asar: { version: asar.version, entry: path.relative(asar.dir, asar.entry), files: asarFiles } };
}

/** A persistent, exclusive transaction. Failure never removes staging or original audit reports. */
export async function openReleaseTransaction({ stateDir, identity, files, audit = scanReleasePrivacy }) {
  assert(path.isAbsolute(stateDir), 'Absolute state directory required'); assert(Array.isArray(files) && files.length, 'Transaction inputs required');
  directory(stateDir);
  // This immutable intent precedes directories, locks and source hashing. A failed
  // initialization remains recognizably ours without blessing any payload bytes.
  const binding = { identity: canonical(identity), inputs: files.map(row => {
    assert((typeof row.file === 'string') !== Buffer.isBuffer(row.content), 'Select a source file or content Buffer');
    const name = nameOnly(row.name ?? path.basename(row.file));
    return { name, ...(row.file ? { source: path.resolve(row.file) } : { contentBytes: row.content.length }),
      ...(row.bytes === undefined ? {} : { bytes: row.bytes }), ...(row.sha256 === undefined ? {} : { sha256: row.sha256 }) };
  }) };
  const initialization = path.join(stateDir, 'initialization.json');
  const entries = readdirSync(stateDir);
  let intent;
  try { intent = smallJson(initialization).value; }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (entries.length !== 0) {
      const previous = smallJson(path.join(stateDir, 'transaction.json')).value;
      assert.equal(previous.kind, 'reader-release-transaction', 'Refusing an unowned nonempty state directory');
      assert.deepEqual(previous.identity, binding.identity, 'Transaction identity or input bytes differ');
      assert.equal(previous.inputs.length, binding.inputs.length);
      for (const [i, declared] of binding.inputs.entries()) {
        const original = previous.inputs[i]; assert.equal(original.name, declared.name);
        assert.equal(original.source, declared.source);
        if (declared.contentBytes !== undefined) assert.equal(original.bytes, declared.contentBytes);
        if (declared.bytes !== undefined) assert.equal(original.bytes, declared.bytes);
        if (declared.sha256 !== undefined) assert.equal(original.sha256, declared.sha256);
      }
    }
    intent = { kind: 'reader-release-transaction-initialization', schemaVersion: 1, binding,
      creator: { pid: process.pid, hostname: hostname(), owner: randomUUID() } };
    try { writeNew(initialization, intent); }
    catch (writeError) { if (writeError.code !== 'EEXIST') throw writeError; intent = smallJson(initialization).value; }
  }
  assert.equal(intent.kind, 'reader-release-transaction-initialization'); assert.equal(intent.schemaVersion, 1);
  assert.deepEqual(intent.binding, binding, 'Transaction identity or input bytes differ');
  assert(readdirSync(stateDir).every(name => ['initialization.json', 'transaction.json', 'transaction.lock', 'stage', 'pending', 'audits', 'audit-events.jsonl', 'remote'].includes(name) || /^stale-lock-[a-f0-9]{64}\.json$/.test(name)), 'Refusing unknown transaction state');
  const stageDir = path.join(stateDir, 'stage'), auditDir = path.join(stateDir, 'audits'), pendingDir = path.join(stateDir, 'pending');
  directory(stageDir); directory(auditDir); directory(pendingDir);
  const lock = path.join(stateDir, 'transaction.lock');
  let lockFd;
  try { lockFd = openSync(lock, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const original = smallJson(lock), previous = original.value;
    assert.equal(previous.hostname, hostname(), 'Cross-host transaction lock cannot be reclaimed');
    assert(Number.isSafeInteger(previous.pid) && previous.pid > 0 && typeof previous.owner === 'string', 'Invalid transaction lock');
    let dead = false; try { process.kill(previous.pid, 0); } catch (probe) { if (probe.code === 'ESRCH') dead = true; }
    assert(dead, 'Transaction owner is alive or cannot be inspected');
    const retained = path.join(stateDir, 'stale-lock-' + digest(original.bytes) + '.json');
    try { writeFileSync(retained, original.bytes, { flag: 'wx', mode: 0o600 }); }
    catch (saveError) { if (saveError.code !== 'EEXIST') throw saveError; assert(smallJson(retained).bytes.equals(original.bytes)); }
    assert(smallJson(lock).bytes.equals(original.bytes), 'Transaction lock changed before reclaim');
    unlinkSync(lock); lockFd = openSync(lock, 'wx', 0o600);
  }
  const owner = randomUUID();
  writeFileSync(lockFd, json({ pid: process.pid, owner, hostname: hostname() })); closeSync(lockFd);
  let closed = false;
  const close = () => { if (closed) return; assert.equal(smallJson(lock).value.owner, owner, 'Transaction lock changed'); unlinkSync(lock); closed = true; };
  try {
    const selected = [];
    for (const row of files) {
      assert((typeof row.file === 'string') !== Buffer.isBuffer(row.content), 'Select a source file or content Buffer');
      const content = Buffer.isBuffer(row.content) ? Buffer.from(row.content) : undefined;
      const file = content ? undefined : path.resolve(row.file), name = nameOnly(row.name ?? path.basename(file));
      assert(!selected.some(s => s.name === name), 'Duplicate transaction filename');
      const actual = content ? { bytes: content.length, sha256: digest(content) } : await fileIdentity(file); assert(actual.bytes > 0, 'Empty transaction payload');
      if (row.sha256 !== undefined) assert.equal(actual.sha256, row.sha256, 'Input digest differs');
      if (row.bytes !== undefined) assert.equal(actual.bytes, row.bytes, 'Input size differs');
      selected.push({ name, ...(file ? { source: file } : {}), ...actual, ...(content ? { content } : {}) });
    }
    const descriptor = { kind: 'reader-release-transaction', schemaVersion: 1, identity: canonical(identity), inputs: selected.map(({ content, ...row }) => row) };
    const descriptorFile = path.join(stateDir, 'transaction.json');
    try { assert.deepEqual(smallJson(descriptorFile).value, descriptor, 'Transaction identity or input bytes differ'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; writeNew(descriptorFile, descriptor); }
    const staged = [];
    for (const row of selected) {
      const target = path.join(stageDir, row.name);
      try { regular(target); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const pending = path.join(pendingDir, randomUUID() + '.pending');
        if (row.content) writeFileSync(pending, row.content, { flag: 'wx', mode: 0o400 });
        else cloneOrCopy(row.source, pending);
        chmodSync(pending, 0o400);
        assert.deepEqual(await fileIdentity(pending), { bytes: row.bytes, sha256: row.sha256 }, 'Incomplete staging copy');
        // Only this locked transaction can publish into its private stage. Keep
        // failed pending copies as evidence, never a half-written final payload.
        assert.equal(smallJson(lock).value.owner, owner); absent(target); renameSync(pending, target);
      }
      const info = await fileIdentity(target); assert.deepEqual(info, { bytes: row.bytes, sha256: row.sha256 }, 'Staged bytes differ');
      const stageStat = regular(target); assert.equal(stageStat.mode & 0o222, 0, 'Stage must remain readonly');
      if (row.source) {
        const sourceStat = regular(row.source); assert(!(sourceStat.dev === stageStat.dev && sourceStat.ino === stageStat.ino), 'Stage must be independent of original');
        assert.deepEqual(await fileIdentity(row.source), info, 'Original changed while staging');
      }
      staged.push({ name: row.name, file: target, ...info });
    }
    assert.deepEqual(readdirSync(stageDir).sort(), staged.map(row => row.name).sort(), 'Unexpected staged input');
    const eventsFile = path.join(stateDir, 'audit-events.jsonl');
    const record = value => { const fd = openSync(eventsFile, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600); try { writeFileSync(fd, JSON.stringify({ at: new Date().toISOString(), ...value }) + '\n'); } finally { closeSync(fd); } };
    const persistentAudit = async (file, options = {}) => {
      assert(!closed, 'Transaction closed'); directory(stageDir); directory(auditDir); assert.equal(smallJson(lock).value.owner, owner);
      const row = staged.find(row => row.file === path.resolve(file)); assert(row, 'Audit input must be registered staging');
      assert(Object.keys(options).every(key => ['profile', 'plainFile', 'projectDir', 'gitleaks', 'sevenZip'].includes(key)), 'Unsupported audit option');
      assert.deepEqual(await fileIdentity(file), { bytes: row.bytes, sha256: row.sha256 }, 'Staged bytes changed');
      const context = await auditContext(options), key = digest(JSON.stringify({ name: row.name, bytes: row.bytes, sha256: row.sha256, context }));
      const receiptFile = path.join(auditDir, key + '.json');
      const check = report => {
        assert.equal(report.kind, 'release-privacy-audit'); assert.equal(report.schemaVersion, 1); assert.equal(report.status, 'PASS');
        assert.equal(report.hashKind, 'file-sha256'); assert.equal(report.artifactSha256, row.sha256); assert.equal(report.profile, context.profile);
        assert.deepEqual(report.scanner, context.scanner); assert(Number.isSafeInteger(report.filesScanned) && report.filesScanned > 0);
        assert(Array.isArray(report.findings) && report.findings.length === 0, 'Audit findings cannot be reused');
      };
      let receipt;
      try { receipt = smallJson(receiptFile).value; } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (receipt) {
        assert.equal(receipt.kind, 'reader-release-audit-receipt'); assert.deepEqual(receipt.context, context); assert.equal(receipt.artifactSha256, row.sha256); assert.equal(receipt.bytes, row.bytes);
        const reportFile = path.join(auditDir, nameOnly(receipt.reportFile)), original = smallJson(reportFile); assert.equal(digest(original.bytes), receipt.reportSha256); check(original.value);
        assert.deepEqual(await fileIdentity(file), { bytes: row.bytes, sha256: row.sha256 });
        assert.deepEqual(await auditContext(options), context, 'Audit tools or policy changed during reuse');
        record({ name: row.name, status: 'REUSED_ORIGINAL_PASS', reportFile: receipt.reportFile, reportSha256: receipt.reportSha256, freshScannerInvoked: false });
        return original.value;
      }
      const attempt = randomUUID(), reportName = key + '-' + attempt + '.report.json';
      try {
        const report = await audit(file, options);
        writeNew(path.join(auditDir, reportName), report); check(report);
        assert.deepEqual(await auditContext(options), context, 'Audit tools or policy changed during scan');
        assert.deepEqual(await fileIdentity(file), { bytes: row.bytes, sha256: row.sha256 }, 'Staged bytes changed during audit');
        const original = readFileSync(path.join(auditDir, reportName));
        writeNew(receiptFile, { kind: 'reader-release-audit-receipt', schemaVersion: 1, artifactSha256: row.sha256, bytes: row.bytes, context, reportFile: reportName, reportSha256: digest(original) });
        record({ name: row.name, status: 'FRESH_PASS', reportFile: reportName, reportSha256: digest(original), freshScannerInvoked: true });
        return report;
      } catch (error) {
        writeNew(path.join(auditDir, key + '-' + attempt + '.failure.json'), { kind: 'reader-release-audit-failure', status: 'NOT_PASS', artifactSha256: row.sha256, context, error: { name: error.name, code: error.code ?? null } });
        record({ name: row.name, status: 'FRESH_NOT_PASS', freshScannerInvoked: true }); throw error;
      }
    };
    return { stateDir, stageDir, files: staged, audit: persistentAudit, close };
  } catch (error) { try { close(); } catch {} throw error; }
}
