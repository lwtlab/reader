import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream, createWriteStream, fstatSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { decryptLog, encryptLog } from './log-crypto.mjs';

const KIND = 'reader-unqualified-candidate-retention';
const MAX_FILES = 64, MAX_FILE_BYTES = 4 * 1024 ** 3, MAX_TOTAL_BYTES = 8 * 1024 ** 3;
const SHA = /^[a-f0-9]{64}$/;
const metadata = ['desktop-artifacts.json', 'SHA256SUMS', 'desktop-qa-source.json'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => JSON.stringify(value, (key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item);
const sortedKeys = object => Object.keys(object).sort();
const exact = (object, keys) => assert.deepEqual(sortedKeys(object), [...keys].sort(), 'Unexpected retention fields');

export function validateRetentionBinding(binding, schemaVersion = Object.hasOwn(binding, 'verifyUpgrade') ? 2 : 1) {
  assert.ok([1, 2].includes(schemaVersion), 'Unsupported retention binding');
  exact(binding, ['sourceRef', 'qaSourceRef', 'workflowSha', 'run', 'attempt', 'target', 'buildOutcome', 'includeRuntime', 'enableUpdates',
    ...(schemaVersion === 2 ? ['verifyUpgrade'] : [])]);
  for (const field of ['sourceRef', 'qaSourceRef', 'workflowSha']) assert.match(binding[field] ?? '', /^[a-f0-9]{40}$/);
  for (const field of ['run', 'attempt']) assert.ok(Number.isSafeInteger(binding[field]) && binding[field] > 0);
  assert.ok(['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64'].includes(binding.target));
  assert.equal(binding.buildOutcome, 'success', 'Only a complete successful build may be retained');
  for (const field of ['includeRuntime', 'enableUpdates', ...(schemaVersion === 2 ? ['verifyUpgrade'] : [])]) assert.equal(typeof binding[field], 'boolean');
  return binding;
}

/** Closed public metadata; encryption never substitutes for a verified producer. */
export function validateRetentionReceipt(receipt, { requireCloud = false } = {}) {
  assert.ok([1, 2].includes(receipt?.schemaVersion), 'Unsupported retention receipt');
  exact(receipt, ['schemaVersion', 'kind', 'status', 'retentionDays', 'binding', 'indexSha256', 'selectionSha256', 'payloads',
    ...(receipt.schemaVersion === 2 ? ['cloudIndexSha256'] : [])]);
  assert.equal(receipt.kind, KIND); assert.equal(receipt.status, 'UNQUALIFIED'); assert.equal(receipt.retentionDays, 3);
  validateRetentionBinding(receipt.binding, receipt.schemaVersion);
  for (const field of ['indexSha256', 'selectionSha256', ...(receipt.schemaVersion === 2 ? ['cloudIndexSha256'] : [])]) assert.match(receipt[field] ?? '', SHA);
  assert.ok(!requireCloud || receipt.schemaVersion === 2, 'A legacy checkpoint has no cloud recipient');
  assert.ok(Array.isArray(receipt.payloads) && receipt.payloads.length > 0 && receipt.payloads.length <= MAX_FILES);
  let total = 0;
  for (const [number, payload] of receipt.payloads.entries()) {
    exact(payload, ['name', 'bytes', 'sha256']);
    assert.equal(payload.name, `payload-${String(number).padStart(2, '0')}.bin`);
    assert.ok(Number.isSafeInteger(payload.bytes) && payload.bytes > 0 && payload.bytes <= MAX_FILE_BYTES);
    assert.match(payload.sha256 ?? '', SHA); total += payload.bytes;
  }
  assert.ok(total <= MAX_TOTAL_BYTES, 'Retained total size bound exceeded');
  return receipt;
}

function safeName(name) {
  assert.equal(typeof name, 'string');
  assert.match(name, /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/);
  assert.ok(!name.endsWith('.') && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name), 'Unsafe retained filename');
  return name;
}
function regular(filename, maximum = MAX_FILE_BYTES) {
  const stat = lstatSync(filename);
  assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'Retained input must be a regular file');
  assert.ok(stat.size > 0 && stat.size <= maximum, 'Retained file size bound exceeded');
  return stat;
}
function smallJson(filename) {
  regular(filename, 256 * 1024);
  return JSON.parse(readFileSync(filename, 'utf8'));
}
function fresh(directory) {
  // Never merge into an existing candidate or follow a caller-provided output link.
  mkdirSync(directory, { mode: 0o700 });
}
function inputStream(filename, before) {
  const fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    assert.ok(opened.isFile() && opened.dev === before.dev && opened.ino === before.ino && opened.size === before.size, 'Retained input changed before opening');
    return createReadStream(filename, { fd, autoClose: true, highWaterMark: 1024 * 1024 });
  } catch (error) { closeSync(fd); throw error; }
}
function unchanged(filename, before) {
  const after = regular(filename);
  for (const key of ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs']) assert.equal(after[key], before[key], 'Retained input changed while reading');
}
function measured(expected) {
  const hash = createHash('sha256'); let count = 0;
  return { stream: new Transform({ transform(chunk, encoding, callback) {
    count += chunk.length;
    if (count > expected) { callback(new Error('Retained stream exceeded its declared size')); return; }
    hash.update(chunk); callback(null, chunk);
  } }), finish() { assert.equal(count, expected, 'Truncated retained stream'); return hash.digest('hex'); } };
}
function select(directory, binding) {
  assert.ok(lstatSync(directory).isDirectory() && !lstatSync(directory).isSymbolicLink(), 'Candidate directory must not be redirected');
  const index = smallJson(path.join(directory, 'desktop-artifacts.json'));
  assert.equal(index.schemaVersion, 1); assert.equal(index.profile, 'core');
  assert.equal(`${index.platform}-${index.arch}`, binding.target);
  assert.match(index.version ?? '', /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/);
  assert.ok(Array.isArray(index.artifacts) && index.artifacts.length >= 3 && index.artifacts.length <= MAX_FILES - metadata.length);
  const platform = { darwin: 'mac', win32: 'win', linux: 'linux' }[index.platform];
  const stem = `Reader-${index.version}-${platform}-${index.arch}-core`;
  const installers = index.platform === 'darwin' ? [`${stem}.dmg`, `${stem}.zip`]
    : index.platform === 'win32' ? [`${stem}-setup.exe`, `${stem}-portable.exe`] : [`${stem}.AppImage`, `${stem}.deb`];
  const feed = `desktop-core-${index.platform}-${index.arch}${index.platform === 'darwin' ? '-mac' : index.platform === 'linux' ? '-linux' : ''}.yml`;
  const allowed = new Set([...installers, ...installers.map(name => `${name}.blockmap`), feed]);
  const names = new Set(); const selected = [];
  for (const entry of index.artifacts) {
    exact(entry, ['name', 'bytes', 'sha256']); safeName(entry.name);
    assert.ok(allowed.has(entry.name), 'Unexpected candidate manifest member');
    assert.ok(!names.has(entry.name.toLowerCase()), 'Duplicate retained filename'); names.add(entry.name.toLowerCase());
    assert.match(entry.sha256 ?? '', SHA);
    assert.ok(Number.isSafeInteger(entry.bytes) && entry.bytes > 0 && entry.bytes <= MAX_FILE_BYTES);
    assert.equal(regular(path.join(directory, entry.name)).size, entry.bytes);
    selected.push({ ...entry });
  }
  for (const name of [...installers, feed]) assert.ok(names.has(name.toLowerCase()), 'Required candidate payload missing');
  const checksum = `${index.artifacts.map(entry => `${entry.sha256}  ${entry.name}`).join('\n')}\n`;
  regular(path.join(directory, 'SHA256SUMS'), 256 * 1024);
  assert.equal(readFileSync(path.join(directory, 'SHA256SUMS'), 'utf8'), checksum, 'Candidate checksum list differs');
  for (const name of metadata) {
    try { lstatSync(path.join(directory, name)); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const bytes = regular(path.join(directory, name), 256 * 1024).size;
    selected.push({ name, bytes, sha256: digest(readFileSync(path.join(directory, name))) });
  }
  assert.ok(selected.reduce((sum, entry) => sum + entry.bytes, 0) <= MAX_TOTAL_BYTES, 'Candidate total size bound exceeded');
  return selected.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** Encrypt only the exact final-file set, never source, unpacked app, logs or libraries. */
export async function retainCandidate(directory, output, { binding, publicKey, cloudPublicKey } = {}) {
  const schemaVersion = cloudPublicKey === undefined ? 1 : 2;
  validateRetentionBinding(binding, schemaVersion);
  const selected = select(directory, binding);
  fresh(output);
  try {
    const files = [], payloads = [];
    for (const [number, entry] of selected.entries()) {
      const name = `payload-${String(number).padStart(2, '0')}.bin`;
      const key = randomBytes(32), iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(canonical({ binding, entry })));
      const input = path.join(directory, entry.name), before = regular(input);
      const plaintext = measured(entry.bytes), ciphertext = measured(entry.bytes);
      await pipeline(inputStream(input, before), plaintext.stream, cipher, ciphertext.stream,
        createWriteStream(path.join(output, name), { flags: 'wx', mode: 0o600 }));
      assert.equal(plaintext.finish(), entry.sha256, 'Candidate bytes differ from the frozen manifest');
      unchanged(input, before);
      payloads.push({ name, bytes: entry.bytes, sha256: ciphertext.finish() });
      files.push({ ...entry, payload: name, key: key.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') });
    }
    // Re-read selection after all streams: a late mutation of a manifest is a failure.
    assert.deepEqual(select(directory, binding), selected, 'Candidate selection changed during retention');
    const index = Buffer.from(JSON.stringify({ schemaVersion, kind: KIND, status: 'UNQUALIFIED', binding, files }));
    const sealed = Buffer.from(JSON.stringify(encryptLog(index, publicKey)));
    writeFileSync(path.join(output, 'index.enc.json'), sealed, { flag: 'wx', mode: 0o600 });
    const cloudSealed = schemaVersion === 2 ? Buffer.from(JSON.stringify(encryptLog(index, cloudPublicKey))) : null;
    if (cloudSealed) writeFileSync(path.join(output, 'cloud-index.enc.json'), cloudSealed, { flag: 'wx', mode: 0o600 });
    const receipt = { schemaVersion, kind: KIND, status: 'UNQUALIFIED', retentionDays: 3, binding,
      indexSha256: digest(sealed), ...(cloudSealed ? { cloudIndexSha256: digest(cloudSealed) } : {}),
      selectionSha256: digest(canonical({ binding, files: selected })), payloads };
    validateRetentionReceipt(receipt);
    const bytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`);
    writeFileSync(path.join(output, 'retention.json'), bytes, { flag: 'wx', mode: 0o600 });
    return { status: 'UNQUALIFIED', files: files.length, receiptSha256: digest(bytes) };
  } catch (error) { rmSync(output, { recursive: true, force: true }); throw error; }
}

/** Restore private diagnostic bytes. A known external receipt hash is mandatory. */
export async function restoreCandidate(directory, output, { privateKey, binding, receiptSha256, recipient = 'maintainer' } = {}) {
  assert.ok(['maintainer', 'cloud'].includes(recipient), 'Unknown checkpoint recipient');
  validateRetentionBinding(binding); assert.match(receiptSha256 ?? '', SHA);
  assert.ok(lstatSync(directory).isDirectory() && !lstatSync(directory).isSymbolicLink());
  regular(path.join(directory, 'retention.json'), 256 * 1024);
  const receiptBytes = readFileSync(path.join(directory, 'retention.json'));
  assert.equal(digest(receiptBytes), receiptSha256, 'Retained receipt differs from the externally verified digest');
  const receipt = validateRetentionReceipt(JSON.parse(receiptBytes), { requireCloud: recipient === 'cloud' });
  assert.deepEqual(receipt.binding, binding);
  const indexNames = ['index.enc.json', ...(receipt.schemaVersion === 2 ? ['cloud-index.enc.json'] : [])];
  const envelopes = new Map();
  for (const name of indexNames) {
    regular(path.join(directory, name), 512 * 1024);
    const bytes = readFileSync(path.join(directory, name));
    assert.equal(digest(bytes), name === 'index.enc.json' ? receipt.indexSha256 : receipt.cloudIndexSha256,
      'Encrypted candidate index changed');
    envelopes.set(name, bytes);
  }
  const sealed = envelopes.get(recipient === 'cloud' ? 'cloud-index.enc.json' : 'index.enc.json');
  const index = JSON.parse(decryptLog(JSON.parse(sealed), privateKey));
  exact(index, ['schemaVersion', 'kind', 'status', 'binding', 'files']);
  assert.equal(index.schemaVersion, receipt.schemaVersion); assert.equal(index.kind, KIND); assert.equal(index.status, 'UNQUALIFIED'); assert.deepEqual(index.binding, binding);
  assert.ok(Array.isArray(index.files) && index.files.length > 0 && index.files.length <= MAX_FILES);
  assert.equal(receipt.payloads.length, index.files.length);
  const names = new Set(), total = index.files.reduce((sum, file) => sum + file.bytes, 0);
  assert.ok(Number.isSafeInteger(total) && total > 0 && total <= MAX_TOTAL_BYTES);
  for (const [number, file] of index.files.entries()) {
    exact(file, ['name', 'bytes', 'sha256', 'payload', 'key', 'iv', 'tag']); safeName(file.name);
    assert.ok(!names.has(file.name.toLowerCase()), 'Duplicate restored filename'); names.add(file.name.toLowerCase());
    assert.equal(file.payload, `payload-${String(number).padStart(2, '0')}.bin`);
    assert.ok(Number.isSafeInteger(file.bytes) && file.bytes > 0 && file.bytes <= MAX_FILE_BYTES); assert.match(file.sha256 ?? '', SHA);
    for (const [field, size] of [['key', 32], ['iv', 12], ['tag', 16]]) {
      assert.equal(typeof file[field], 'string'); const decoded = Buffer.from(file[field], 'base64');
      assert.equal(decoded.length, size); assert.equal(decoded.toString('base64'), file[field]);
    }
    const payload = receipt.payloads[number]; exact(payload, ['name', 'bytes', 'sha256']);
    assert.equal(payload.name, file.payload); assert.equal(payload.bytes, file.bytes); assert.match(payload.sha256 ?? '', SHA);
  }
  const files = index.files.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 }));
  assert.equal(digest(canonical({ binding, files })), receipt.selectionSha256, 'Retained plaintext selection differs');
  assert.deepEqual(readdirSync(directory).sort(), [...indexNames, 'retention.json', ...receipt.payloads.map(file => file.name)].sort(), 'Unexpected retained files');
  fresh(output);
  try {
    for (const [number, file] of index.files.entries()) {
      const input = path.join(directory, file.payload), before = regular(input);
      assert.equal(before.size, file.bytes, 'Truncated encrypted payload');
      const entry = { name: file.name, bytes: file.bytes, sha256: file.sha256 };
      const decipher = createDecipheriv('aes-256-gcm', Buffer.from(file.key, 'base64'), Buffer.from(file.iv, 'base64'));
      decipher.setAAD(Buffer.from(canonical({ binding, entry }))); decipher.setAuthTag(Buffer.from(file.tag, 'base64'));
      const ciphertext = measured(file.bytes), plaintext = measured(file.bytes);
      await pipeline(inputStream(input, before), ciphertext.stream, decipher, plaintext.stream,
        createWriteStream(path.join(output, file.name), { flags: 'wx', mode: 0o600 }));
      assert.equal(ciphertext.finish(), receipt.payloads[number].sha256, 'Retained ciphertext digest differs');
      assert.equal(plaintext.finish(), file.sha256, 'Restored candidate digest differs'); unchanged(input, before);
    }
    select(output, binding);
    writeFileSync(path.join(output, 'UNQUALIFIED.json'), `${JSON.stringify({ schemaVersion: 1, kind: KIND, status: 'UNQUALIFIED', binding, receiptSha256, retentionReceipt: receipt, files })}\n`, { flag: 'wx', mode: 0o600 });
    return { status: 'UNQUALIFIED', files: index.files.length, receiptSha256 };
  } catch (error) { rmSync(output, { recursive: true, force: true }); throw error; }
}

/** Recheck every exact restored byte against the externally trusted sealed receipt. */
export async function verifyRestoredCandidate(directory, { binding, receiptSha256 } = {}) {
  validateRetentionBinding(binding); assert.match(receiptSha256 ?? '', SHA);
  assert.ok(lstatSync(directory).isDirectory() && !lstatSync(directory).isSymbolicLink());
  const record = smallJson(path.join(directory, 'UNQUALIFIED.json'));
  exact(record, ['schemaVersion', 'kind', 'status', 'binding', 'receiptSha256', 'retentionReceipt', 'files']);
  assert.equal(record.schemaVersion, 1); assert.equal(record.kind, KIND); assert.equal(record.status, 'UNQUALIFIED');
  assert.equal(record.receiptSha256, receiptSha256); assert.deepEqual(record.binding, binding);
  assert.equal(digest(`${JSON.stringify(record.retentionReceipt, null, 2)}\n`), receiptSha256,
    'Restored provenance differs from the externally verified retention receipt');
  validateRetentionReceipt(record.retentionReceipt);
  assert.deepEqual(record.retentionReceipt.binding, binding);
  assert.equal(digest(canonical({ binding, files: record.files })), record.retentionReceipt.selectionSha256);
  assert.deepEqual(select(directory, binding), record.files, 'Restored selection or metadata changed');
  for (const entry of record.files) {
    const filename = path.join(directory, entry.name), before = regular(filename), bytes = measured(entry.bytes);
    await pipeline(inputStream(filename, before), bytes.stream, new Transform({ transform(chunk, encoding, callback) { callback(); } }));
    assert.equal(bytes.finish(), entry.sha256, 'Restored candidate bytes changed'); unchanged(filename, before);
  }
  return { ...binding };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [command, input, output, keyFile, expectedFile, ...extra] = process.argv.slice(2);
    assert.ok(input && output && !extra.length);
    let result;
    if (command === 'seal') {
      assert.ok(!keyFile && !expectedFile);
      const env = process.env;
      assert.ok(['true', 'false'].includes(env.READER_INCLUDE_RUNTIME) && ['true', 'false'].includes(env.READER_ENABLE_UPDATES)
        && ['true', 'false'].includes(env.READER_VERIFY_UPGRADE));
      const binding = { sourceRef: env.SOURCE_REF, qaSourceRef: env.QA_SOURCE_REF || env.SOURCE_REF, workflowSha: env.GITHUB_SHA,
        run: Number(env.GITHUB_RUN_ID), attempt: Number(env.GITHUB_RUN_ATTEMPT), target: env.BUILD_TARGET,
        buildOutcome: env.BUILD_OUTCOME, includeRuntime: env.READER_INCLUDE_RUNTIME === 'true', enableUpdates: env.READER_ENABLE_UPDATES === 'true',
        verifyUpgrade: env.READER_VERIFY_UPGRADE === 'true' };
      result = await retainCandidate(path.resolve(input), path.resolve(output), { binding,
        publicKey: readFileSync(new URL('./build-logs-public.pem', import.meta.url)),
        cloudPublicKey: readFileSync(new URL('./checkpoints-public.pem', import.meta.url)) });
    } else if (command === 'restore-cloud') {
      assert.ok(keyFile && !expectedFile);
      const expected = smallJson(path.resolve(keyFile)); exact(expected, ['binding', 'receiptSha256']);
      const privateKey = process.env.READER_CHECKPOINT_PRIVATE_KEY;
      delete process.env.READER_CHECKPOINT_PRIVATE_KEY;
      assert.ok(privateKey, 'Cloud checkpoint key unavailable');
      result = await restoreCandidate(path.resolve(input), path.resolve(output), { privateKey, recipient: 'cloud', ...expected });
    } else {
      assert.equal(command, 'restore'); assert.ok(keyFile && expectedFile);
      const expected = smallJson(path.resolve(expectedFile)); exact(expected, ['binding', 'receiptSha256']);
      result = await restoreCandidate(path.resolve(input), path.resolve(output), { privateKey: readFileSync(path.resolve(keyFile)), ...expected });
    }
    console.log(JSON.stringify(result));
  } catch {
    // The caller may be a public runner. Details stay out of its console.
    console.error('Candidate retention failed; no restored or retained output is qualified.'); process.exitCode = 1;
  }
}
