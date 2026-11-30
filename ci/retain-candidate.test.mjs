import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decryptLog, encryptLog } from './log-crypto.mjs';
import { retainCandidate, restoreCandidate, verifyRestoredCandidate } from './retain-candidate.mjs';

const recipient = generateKeyPairSync('rsa', { modulusLength: 2048 });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const binding = { sourceRef: '1'.repeat(40), qaSourceRef: '2'.repeat(40), workflowSha: '3'.repeat(40),
  run: 121, attempt: 2, target: 'linux-x64', buildOutcome: 'success', includeRuntime: true, enableUpdates: true };
function fixture(t, target = 'linux-x64') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'reader-retention-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = path.join(root, 'candidate'), retained = path.join(root, 'retained'), output = path.join(root, 'restored'); mkdirSync(input);
  const [platform, arch] = target.split('-'), osName = { darwin: 'mac', win32: 'win', linux: 'linux' }[platform];
  const stem = `Reader-1.2.3-${osName}-${arch}-core`;
  const installers = platform === 'darwin' ? [`${stem}.dmg`, `${stem}.zip`]
    : platform === 'win32' ? [`${stem}-setup.exe`, `${stem}-portable.exe`] : [`${stem}.AppImage`, `${stem}.deb`];
  const names = [...installers, `${installers[0]}.blockmap`, `desktop-core-${platform}-${arch}${platform === 'darwin' ? '-mac' : platform === 'linux' ? '-linux' : ''}.yml`];
  const artifacts = names.map((name, number) => {
    const bytes = Buffer.from(`AUTHORED-PRIVATE-CANDIDATE-${number}\n`); writeFileSync(path.join(input, name), bytes);
    return { name, bytes: bytes.length, sha256: digest(bytes) };
  });
  const index = { schemaVersion: 1, version: '1.2.3', platform, arch, profile: 'core', signing: 'not-verified', artifacts };
  const save = () => {
    writeFileSync(path.join(input, 'desktop-artifacts.json'), `${JSON.stringify(index, null, 2)}\n`);
    writeFileSync(path.join(input, 'SHA256SUMS'), `${index.artifacts.map(file => `${file.sha256}  ${file.name}`).join('\n')}\n`);
  }; save();
  writeFileSync(path.join(input, 'desktop-qa-source.json'), '{"synthetic":true}\n');
  // Source, unpacked applications and unrelated diagnostics must never be copied.
  mkdirSync(path.join(input, 'linux-unpacked')); writeFileSync(path.join(input, 'linux-unpacked', 'private-source.txt'), 'SYNTHETIC-NOT-RETAINED');
  writeFileSync(path.join(input, 'do-not-retain.log'), 'SYNTHETIC-NOT-RETAINED');
  return { root, input, retained, output, index, save, binding: { ...binding, target },
    async seal() { return retainCandidate(input, retained, { binding: this.binding, publicKey: recipient.publicKey }); },
    async restore(receipt, overrides = {}) { return restoreCandidate(retained, output, { binding: this.binding, privateKey: recipient.privateKey, ...receipt, ...overrides }); } };
}
for (const target of ['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64']) {
  test(`${target}: exact encrypted candidate bytes restore with externally bound provenance, remaining unqualified`, async t => {
    const f = fixture(t, target), sealed = await f.seal();
    assert.equal(sealed.status, 'UNQUALIFIED'); assert.equal(sealed.files, 7);
    for (const name of readdirSync(f.retained)) assert.doesNotMatch(readFileSync(path.join(f.retained, name)).toString(), /AUTHORED-PRIVATE|SYNTHETIC-NOT-RETAINED/);
    const expected = { binding: f.binding, receiptSha256: sealed.receiptSha256 };
    const restored = await f.restore(expected); assert.equal(restored.status, 'UNQUALIFIED');
    for (const file of f.index.artifacts) assert.deepEqual(readFileSync(path.join(f.output, file.name)), readFileSync(path.join(f.input, file.name)));
    assert.equal(existsSync(path.join(f.output, 'linux-unpacked')), false); assert.equal(existsSync(path.join(f.output, 'do-not-retain.log')), false);
    assert.deepEqual(await verifyRestoredCandidate(f.output, expected), f.binding);
    if (process.platform !== 'win32') assert.equal(lstatSync(path.join(f.output, f.index.artifacts[0].name)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(path.join(f.output, 'UNQUALIFIED.json'))).status, 'UNQUALIFIED');
  });
}
test('streaming payload roundtrip spans many chunks without whole-file JSON/base64 retention', async t => {
  const f = fixture(t), entry = f.index.artifacts[0], data = Buffer.alloc(12 * 1024 * 1024, 0x5a);
  writeFileSync(path.join(f.input, entry.name), data); entry.bytes = data.length; entry.sha256 = digest(data); f.save();
  const sealed = await f.seal(), receipt = JSON.parse(readFileSync(path.join(f.retained, 'retention.json')));
  assert.ok(lstatSync(path.join(f.retained, 'index.enc.json')).size < 64 * 1024);
  assert.ok(receipt.payloads.some(file => file.bytes === data.length));
  await f.restore({ receiptSha256: sealed.receiptSha256 });
  assert.equal(digest(readFileSync(path.join(f.output, entry.name))), entry.sha256);
});
test('failed build, wrong target and incomplete installer manifest cannot create retained output', async t => {
  for (const change of ['failed', 'wrong-target', 'incomplete']) {
    const f = fixture(t);
    if (change === 'failed') f.binding.buildOutcome = 'failure';
    if (change === 'wrong-target') f.binding.target = 'win32-x64';
    if (change === 'incomplete') { f.index.artifacts.shift(); f.save(); }
    await assert.rejects(f.seal()); assert.equal(existsSync(f.retained), false);
  }
});
test('wrong source bytes, forged manifest size and huge declared size cannot be sealed', async t => {
  for (const change of ['bytes', 'size', 'huge']) {
    const f = fixture(t), entry = f.index.artifacts[0];
    if (change === 'bytes') writeFileSync(path.join(f.input, entry.name), Buffer.alloc(entry.bytes, 0x78));
    else { entry.bytes = change === 'size' ? entry.bytes + 1 : 5 * 1024 ** 3; f.save(); }
    await assert.rejects(f.seal()); assert.equal(existsSync(f.retained), false);
  }
});
test('source manifest traversal, alias collision and symbolic links are rejected', async t => {
  for (const change of ['traversal', 'alias', 'symlink', 'dangling-metadata']) {
    const f = fixture(t), entry = f.index.artifacts[0];
    if (change === 'traversal') entry.name = '../private.zip';
    if (change === 'alias') f.index.artifacts.push({ ...entry, name: entry.name.toUpperCase() });
    if (change === 'symlink') {
      const original = path.join(f.input, entry.name); rmSync(original); symlinkSync(path.join(f.input, f.index.artifacts[1].name), original);
    }
    if (change === 'dangling-metadata') {
      const filename = path.join(f.input, 'desktop-qa-source.json'); rmSync(filename); symlinkSync(path.join(f.input, 'missing.json'), filename);
    }
    f.save(); await assert.rejects(f.seal()); assert.equal(existsSync(f.retained), false);
  }
});
test('existing output and candidate directories are never overwritten', async t => {
  const f = fixture(t); mkdirSync(f.retained); writeFileSync(path.join(f.retained, 'keep'), 'owned elsewhere');
  await assert.rejects(f.seal()); assert.equal(readFileSync(path.join(f.retained, 'keep'), 'utf8'), 'owned elsewhere');
  rmSync(f.retained, { recursive: true }); const sealed = await f.seal();
  mkdirSync(f.output); writeFileSync(path.join(f.output, 'keep'), 'owned elsewhere');
  await assert.rejects(f.restore({ receiptSha256: sealed.receiptSha256 }));
  assert.equal(readFileSync(path.join(f.output, 'keep'), 'utf8'), 'owned elsewhere');
});
test('wrong receipt, workflow, run, attempt, source and private key fail closed', async t => {
  const f = fixture(t), sealed = await f.seal();
  await assert.rejects(f.restore({ receiptSha256: '0'.repeat(64) }));
  for (const field of ['workflowSha', 'sourceRef', 'run', 'attempt']) {
    const changed = { ...f.binding, [field]: typeof f.binding[field] === 'number' ? 8 : '8'.repeat(40) };
    await assert.rejects(f.restore({ receiptSha256: sealed.receiptSha256 }, { binding: changed }));
  }
  await assert.rejects(f.restore({ receiptSha256: sealed.receiptSha256 }, { privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey }));
  assert.equal(existsSync(f.output), false);
});
test('truncated, changed, appended, linked and extra ciphertext leave no restored output', async t => {
  for (const change of ['truncated', 'changed', 'appended', 'linked', 'extra']) {
    const f = fixture(t), sealed = await f.seal();
    const filename = path.join(f.retained, 'payload-00.bin'), bytes = readFileSync(filename);
    if (change === 'truncated') truncateSync(filename, bytes.length - 1);
    if (change === 'changed') { bytes[0] ^= 1; writeFileSync(filename, bytes); }
    if (change === 'appended') writeFileSync(filename, Buffer.concat([bytes, Buffer.from('tail')]));
    if (change === 'linked') { rmSync(filename); symlinkSync(path.join(f.retained, 'payload-01.bin'), filename); }
    if (change === 'extra') writeFileSync(path.join(f.retained, 'other-secret.txt'), 'authored');
    await assert.rejects(f.restore({ receiptSha256: sealed.receiptSha256 })); assert.equal(existsSync(f.output), false);
  }
});
test('even a recipient-forged encrypted index cannot restore traversal, duplicate or oversized entries', async t => {
  for (const change of ['traversal', 'duplicate', 'huge']) {
    const f = fixture(t); await f.seal();
    const receiptFile = path.join(f.retained, 'retention.json'), indexFile = path.join(f.retained, 'index.enc.json');
    const receipt = JSON.parse(readFileSync(receiptFile)), index = JSON.parse(decryptLog(JSON.parse(readFileSync(indexFile)), recipient.privateKey));
    if (change === 'traversal') index.files[0].name = '../outside';
    if (change === 'duplicate') index.files[1].name = index.files[0].name;
    if (change === 'huge') index.files[0].bytes = 5 * 1024 ** 3;
    const sealed = Buffer.from(JSON.stringify(encryptLog(Buffer.from(JSON.stringify(index)), recipient.publicKey)));
    writeFileSync(indexFile, sealed); receipt.indexSha256 = digest(sealed);
    const bytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`); writeFileSync(receiptFile, bytes);
    await assert.rejects(f.restore({ receiptSha256: digest(bytes) })); assert.equal(existsSync(f.output), false);
    assert.equal(existsSync(path.join(f.root, 'outside')), false);
  }
});
test('QA provenance rejects restored-byte mutation and self-rewritten hashes or qualification status', async t => {
  for (const change of ['bytes', 'rewrite', 'qualified']) {
    const f = fixture(t), sealed = await f.seal(), expected = { binding: f.binding, receiptSha256: sealed.receiptSha256 };
    await f.restore(expected);
    if (change !== 'qualified') writeFileSync(path.join(f.output, f.index.artifacts[0].name), 'mutated candidate');
    if (change === 'rewrite') {
      const recordFile = path.join(f.output, 'UNQUALIFIED.json'), record = JSON.parse(readFileSync(recordFile));
      record.files[0].sha256 = '4'.repeat(64); writeFileSync(recordFile, JSON.stringify(record));
    }
    if (change === 'qualified') {
      const recordFile = path.join(f.output, 'UNQUALIFIED.json'), record = JSON.parse(readFileSync(recordFile));
      record.status = 'PASS'; writeFileSync(recordFile, JSON.stringify(record));
    }
    await assert.rejects(verifyRestoredCandidate(f.output, expected));
  }
});

test('real sealing CLI reads the exact CI binding and emits only bounded unqualified metadata', t => {
  const f = fixture(t);
  const env = { ...process.env, SOURCE_REF: f.binding.sourceRef, QA_SOURCE_REF: f.binding.qaSourceRef,
    GITHUB_SHA: f.binding.workflowSha, GITHUB_RUN_ID: String(f.binding.run), GITHUB_RUN_ATTEMPT: String(f.binding.attempt),
    BUILD_TARGET: f.binding.target, BUILD_OUTCOME: 'success', READER_INCLUDE_RUNTIME: 'true', READER_ENABLE_UPDATES: 'true' };
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./retain-candidate.mjs', import.meta.url)), 'seal', f.input, f.retained],
    { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout); assert.equal(output.status, 'UNQUALIFIED'); assert.equal(output.files, 7);
  assert.match(output.receiptSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(readFileSync(path.join(f.retained, 'retention.json'))).binding, f.binding);
  assert.doesNotMatch(result.stdout + result.stderr, /AUTHORED-PRIVATE|SYNTHETIC-NOT-RETAINED/);
});

test('restored provenance remains valid before and after installer materialization and independent QA', async t => {
  const target = `${process.platform}-${process.arch}`;
  if (!['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64'].includes(target)) return t.skip('Unsupported native host');
  const f = fixture(t, target), sealed = await f.seal(), expected = { binding: f.binding, receiptSha256: sealed.receiptSha256 };
  await f.restore(expected); await verifyRestoredCandidate(f.output, expected);
  const { materializeCandidate, executeRecheck, recheckPlan } = await import('./recheck-candidate.mjs');
  const installed = path.join(f.root, 'installed-app');
  const executable = process.platform === 'darwin' ? path.join(installed, 'Contents/MacOS/Reader')
    : path.join(installed, process.platform === 'win32' ? 'Reader.exe' : 'reader');
  mkdirSync(path.dirname(executable), { recursive: true }); writeFileSync(executable, 'AUTHORED INSTALLER MATERIALIZATION');
  await materializeCandidate(f.root, f.output, target, async () => ({ executable,
    install: async () => {}, remove: async () => rmSync(installed, { recursive: true }), cleanup: async () => {} }));
  const result = await executeRecheck(recheckPlan(target, { source: f.root, sourceRef: f.binding.sourceRef, verifyUpgrade: false }), async () => ({ code: 0 }));
  assert.equal(result.status, 'PASS');
  // This checks the real provenance interfaces; the stubbed native assertions above are no acceptance receipt.
  assert.deepEqual(await verifyRestoredCandidate(f.output, expected), f.binding);
  assert.equal(JSON.parse(readFileSync(path.join(f.output, 'UNQUALIFIED.json'))).status, 'UNQUALIFIED');
});
