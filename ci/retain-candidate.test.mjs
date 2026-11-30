import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decryptLog, encryptLog } from './log-crypto.mjs';
import { retainCandidate, restoreCandidate, verifyRestoredCandidate, validateRetentionReceipt, validateRetentionBinding } from './retain-candidate.mjs';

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
    async seal(options = {}) { return retainCandidate(input, retained, { binding: this.binding, publicKey: recipient.publicKey, ...options }); },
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
    BUILD_TARGET: f.binding.target, BUILD_OUTCOME: 'success', READER_INCLUDE_RUNTIME: 'true', READER_ENABLE_UPDATES: 'true', READER_VERIFY_UPGRADE: 'true' };
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./retain-candidate.mjs', import.meta.url)), 'seal', f.input, f.retained],
    { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout); assert.equal(output.status, 'UNQUALIFIED'); assert.equal(output.files, 7);
  assert.match(output.receiptSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(readFileSync(path.join(f.retained, 'retention.json'))).binding, { ...f.binding, verifyUpgrade: true });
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


const cloudRecipient = generateKeyPairSync('rsa', { modulusLength: 2048 });
for (const verifyUpgrade of [true, false]) {
  test(`dual-recipient checkpoint retains exact upgrade policy ${verifyUpgrade} for both independent recipients`, async t => {
    const f = fixture(t); f.binding.verifyUpgrade = verifyUpgrade;
    const sealed = await f.seal({ cloudPublicKey: cloudRecipient.publicKey });
    const receipt = JSON.parse(readFileSync(path.join(f.retained, 'retention.json')));
    assert.equal(receipt.schemaVersion, 2);
    assert.equal(validateRetentionReceipt(receipt, { requireCloud: true }), receipt);
    assert.equal(receipt.binding.verifyUpgrade, verifyUpgrade);
    assert.match(receipt.cloudIndexSha256, /^[a-f0-9]{64}$/);
    const indexes = ['index.enc.json', 'cloud-index.enc.json'].map((name, i) => JSON.parse(decryptLog(
      JSON.parse(readFileSync(path.join(f.retained, name))), i ? cloudRecipient.privateKey : recipient.privateKey)));
    assert.deepEqual(indexes[0], indexes[1], 'Both wrappers must contain the same original file keys and byte identities');
    const expected = { binding: f.binding, receiptSha256: sealed.receiptSha256 };
    for (const [name, recipientName, key] of [['maintainer-output', 'maintainer', recipient.privateKey], ['cloud-output', 'cloud', cloudRecipient.privateKey]]) {
      const output = path.join(f.root, name);
      const result = await restoreCandidate(f.retained, output, { ...expected, recipient: recipientName, privateKey: key });
      assert.equal(result.status, 'UNQUALIFIED');
      assert.deepEqual(await verifyRestoredCandidate(output, expected), f.binding);
      for (const file of f.index.artifacts) assert.deepEqual(readFileSync(path.join(output, file.name)), readFileSync(path.join(f.input, file.name)));
    }
    await assert.rejects(f.restore(expected, { recipient: 'cloud' }));
    assert.equal(existsSync(f.output), false, 'A maintainer key cannot decrypt the cloud recipient');
    await assert.rejects(f.restore(expected, { recipient: 'maintainer', privateKey: cloudRecipient.privateKey }));
  });
}

test('schema and closed receipt reject downgrade, missing policy, extra fields and unsupported cloud access', async t => {
  const legacy = fixture(t), sealed = await legacy.seal();
  await assert.rejects(legacy.restore({ receiptSha256: sealed.receiptSha256 }, { recipient: 'cloud' }));
  const receipt = JSON.parse(readFileSync(path.join(legacy.retained, 'retention.json')));
  for (const change of [r => r.schemaVersion = 3, r => r.extra = true, r => r.binding.verifyUpgrade = true,
    r => r.payloads[0].bytes = 5 * 1024 ** 3, r => r.payloads[0].name = '../payload.bin']) {
    const changed = structuredClone(receipt); change(changed); assert.throws(() => validateRetentionReceipt(changed));
  }
  const missingPolicy = fixture(t); await assert.rejects(missingPolicy.seal({ cloudPublicKey: cloudRecipient.publicKey }));
  const noCloud = fixture(t); noCloud.binding.verifyUpgrade = true; await assert.rejects(noCloud.seal());
  assert.throws(() => validateRetentionBinding({ ...binding, verifyUpgrade: 'false' }));
});

test('each dual wrapper is hash-bound even when restoring through the other recipient', async t => {
  for (const name of ['index.enc.json', 'cloud-index.enc.json']) {
    const f = fixture(t); f.binding.verifyUpgrade = true;
    const sealed = await f.seal({ cloudPublicKey: cloudRecipient.publicKey });
    const filename = path.join(f.retained, name), bytes = readFileSync(filename); bytes[10] ^= 1; writeFileSync(filename, bytes);
    await assert.rejects(f.restore({ receiptSha256: sealed.receiptSha256 }));
    await assert.rejects(f.restore({ receiptSha256: sealed.receiptSha256 }, { recipient: 'cloud', privateKey: cloudRecipient.privateKey }));
    assert.equal(existsSync(f.output), false);
  }
});

test('cloud CLI consumes only its step environment key and never prints or writes private key material', async t => {
  const f = fixture(t); f.binding.verifyUpgrade = true;
  const sealed = await f.seal({ cloudPublicKey: cloudRecipient.publicKey });
  const expected = { binding: f.binding, receiptSha256: sealed.receiptSha256 }, expectedFile = path.join(f.root, 'expected.json');
  writeFileSync(expectedFile, JSON.stringify(expected));
  const key = cloudRecipient.privateKey.export({ format: 'pem', type: 'pkcs8' });
  const args = [fileURLToPath(new URL('./retain-candidate.mjs', import.meta.url)), 'restore-cloud', f.retained, f.output, expectedFile];
  for (const privateKey of [undefined, recipient.privateKey.export({ format: 'pem', type: 'pkcs8' })]) {
    const env = { ...process.env }; delete env.READER_CHECKPOINT_PRIVATE_KEY;
    if (privateKey) env.READER_CHECKPOINT_PRIVATE_KEY = privateKey;
    const result = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
    assert.equal(result.status, 1); assert.equal(existsSync(f.output), false);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE KEY|AUTHORED-PRIVATE/);
  }
  const result = spawnSync(process.execPath, args, { env: { ...process.env, READER_CHECKPOINT_PRIVATE_KEY: key }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'UNQUALIFIED');
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE KEY|AUTHORED-PRIVATE/);
  assert.deepEqual(await verifyRestoredCandidate(f.output, expected), f.binding);
  for (const name of readdirSync(f.output)) assert.doesNotMatch(readFileSync(path.join(f.output, name)).toString(), /PRIVATE KEY/);
});

test('production seal refuses missing cloud public key or upgrade policy instead of silently emitting legacy bytes', t => {
  const f = fixture(t), copiedTool = path.join(f.root, 'tool'); mkdirSync(copiedTool);
  for (const name of ['retain-candidate.mjs', 'log-crypto.mjs', 'build-logs-public.pem']) {
    writeFileSync(path.join(copiedTool, name), readFileSync(new URL(name, import.meta.url)));
  }
  const env = { ...process.env, SOURCE_REF: f.binding.sourceRef, QA_SOURCE_REF: f.binding.qaSourceRef,
    GITHUB_SHA: f.binding.workflowSha, GITHUB_RUN_ID: String(f.binding.run), GITHUB_RUN_ATTEMPT: String(f.binding.attempt),
    BUILD_TARGET: f.binding.target, BUILD_OUTCOME: 'success', READER_INCLUDE_RUNTIME: 'true', READER_ENABLE_UPDATES: 'true', READER_VERIFY_UPGRADE: 'false' };
  // The tool copy intentionally has no cloud public key; no v1 fallback is allowed.
  const missingKey = spawnSync(process.execPath, [realpathSync(path.join(copiedTool, 'retain-candidate.mjs')), 'seal', f.input, f.retained], { env, encoding: 'utf8' });
  assert.equal(missingKey.status, 1); assert.equal(existsSync(f.retained), false);
  delete env.READER_VERIFY_UPGRADE;
  const missingPolicy = spawnSync(process.execPath, [fileURLToPath(new URL('./retain-candidate.mjs', import.meta.url)), 'seal', f.input, f.retained], { env, encoding: 'utf8' });
  assert.equal(missingPolicy.status, 1); assert.equal(existsSync(f.retained), false);
  assert.doesNotMatch(missingKey.stdout + missingKey.stderr + missingPolicy.stdout + missingPolicy.stderr, /PRIVATE KEY|AUTHORED-PRIVATE/);
});
