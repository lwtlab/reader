import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyRecheckBaseline } from './verify-recheck-baseline.mjs';

const digest = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const original = [
  { name: 'desktop-artifacts.json', content: '{"schemaVersion":1,"version":"1.2.2","synthetic":true}\n' },
  { name: 'SHA256SUMS', content: 'authored checksum fixture\n' },
  { name: 'Reader-1.2.2-linux-x64-core.AppImage', content: 'AUTHORED ORIGINAL INSTALLER\n' },
  { name: 'Reader-1.2.2-linux-x64-core.deb', content: 'AUTHORED SECOND INSTALLER\n' },
];
function fixture(t, entries = original) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'reader-recheck-baseline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = path.join(root, 'original.zip'), directory = path.join(root, 'candidate'); mkdirSync(directory);
  // This executes the real ZIP encoder; no mocked archive reader or extraction helper.
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', `
import json, stat, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'x', compression=zipfile.ZIP_DEFLATED) as archive:
 for entry in json.loads(sys.argv[2]):
  info=zipfile.ZipInfo(entry['name']); info.create_system=3; info.compress_type=zipfile.ZIP_DEFLATED
  info.external_attr=((stat.S_IFLNK|0o777) if entry.get('link') else (stat.S_IFDIR|0o700) if entry.get('directory') else (stat.S_IFREG|0o600))<<16
  archive.writestr(info,entry.get('content','').encode('utf8'))
`, archive, JSON.stringify(entries)], { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const entry of original) writeFileSync(path.join(directory, entry.name), entry.content);
  return { root, archive, directory, approved: { archive_digest: digest(readFileSync(archive)) },
    verify(approved = this.approved) { return verifyRecheckBaseline(archive, directory, approved); } };
}

test('the actual authored ZIP and each extracted regular file must match the reviewed digest', async t => {
  const f = fixture(t);
  await f.verify();
  // Normal archive compression does not change what must be compared: every file is read.
  assert.ok(readFileSync(f.archive).includes(Buffer.from('Reader-1.2.2-linux-x64-core.deb')));
  assert.equal(existsSync(path.join(f.root, 'escape')), false);
});
test('wrong or missing reviewed archive digest fails before trusting a consistent directory', async t => {
  const f = fixture(t);
  for (const approved of [undefined, {}, { archive_digest: 'sha256:' + '0'.repeat(64) }, { archive_digest: 'not-a-digest' }]) {
    await assert.rejects(verifyRecheckBaseline(f.archive, f.directory, approved));
  }
});
test('changed archive bytes fail even when the local directory still matches its original files', async t => {
  const f = fixture(t), bytes = readFileSync(f.archive); bytes[35] ^= 1; writeFileSync(f.archive, bytes);
  await assert.rejects(f.verify(), /reviewed producer/);
});
test('truncated ZIP is rejected even if its now-corrupt bytes have a newly supplied matching digest', async t => {
  const f = fixture(t), truncated = readFileSync(f.archive).subarray(0, -22); writeFileSync(f.archive, truncated);
  await assert.rejects(f.verify({ archive_digest: digest(truncated) }));
});
test('changed, missing or truncated extracted installer bytes never inherit original archive acceptance', async t => {
  for (const change of ['changed', 'missing', 'truncated']) {
    const f = fixture(t), filename = path.join(f.directory, original.at(-1).name);
    if (change === 'missing') rmSync(filename);
    else writeFileSync(filename, change === 'changed' ? 'X'.repeat(Buffer.byteLength(original.at(-1).content)) : 'short');
    await assert.rejects(f.verify());
  }
});
test('unsafe ZIP member names, aliases, directories and archive links are rejected without extraction', async t => {
  const badEntries = [
    { name: '../escape', content: 'AUTHORED ESCAPE' },
    { name: '/escape', content: 'AUTHORED ABSOLUTE PATH' },
    { name: 'nested/escape', content: 'AUTHORED NESTED PATH' },
    { name: 'nested\\escape', content: 'AUTHORED WINDOWS PATH' },
    { name: 'C:escape', content: 'AUTHORED DRIVE PATH' },
    { name: 'SHA256SUMS.', content: 'AUTHORED TRAILING DOT' },
    { name: 'Desktop-artifacts.json', content: 'AUTHORED CASE ALIAS' },
    { name: '资料.json', content: 'AUTHORED NONASCII NAME' },
    { name: 'folder/', directory: true },
    { name: 'linked-installer', content: original.at(-1).name, link: true },
  ];
  for (const entry of badEntries) {
    const f = fixture(t, [...original, entry]);
    await assert.rejects(f.verify());
    assert.equal(existsSync(path.join(f.root, 'escape')), false);
  }
});
test('local symlink to even identical approved bytes is rejected', async t => {
  const f = fixture(t), filename = path.join(f.directory, original.at(-1).name), target = path.join(f.root, 'same-bytes');
  writeFileSync(target, readFileSync(filename)); rmSync(filename);
  try { symlinkSync(target, filename); } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) return t.skip('Host does not permit creating test symlinks');
    throw error;
  }
  await assert.rejects(f.verify());
});
test('duplicate physical ZIP members and an archive without required metadata fail closed', async t => {
  for (const entries of [[...original, original[0]], original.filter(entry => entry.name !== 'desktop-artifacts.json')]) {
    const f = fixture(t, entries); await assert.rejects(f.verify());
  }
});

test('an extra local file is not part of the approved flat artifact directory', async t => {
  const f = fixture(t); writeFileSync(path.join(f.directory, 'unapproved.exe'), 'authored extra');
  await assert.rejects(f.verify());
});
test('the original ZIP itself must be a regular file rather than a symbolic link', async t => {
  const f = fixture(t), linked = path.join(f.root, 'linked.zip');
  try { symlinkSync(f.archive, linked); } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) return t.skip('Host does not permit creating test symlinks');
    throw error;
  }
  await assert.rejects(verifyRecheckBaseline(linked, f.directory, f.approved));
});
test('extra local case aliases cannot hide behind case-folded directory membership', async t => {
  if (process.platform !== 'linux') return t.skip('Distinct case aliases need a case-sensitive Linux filesystem');
  const f = fixture(t); writeFileSync(path.join(f.directory, 'sha256sums'), 'authored conflicting alias');
  await assert.rejects(f.verify());
});

test('maintainer PYTHONOPTIMIZE cannot disable archive or local-byte guards', async t => {
  const f = fixture(t);
  writeFileSync(path.join(f.directory, 'desktop-artifacts.json'), 'synthetic tampered local manifest');
  const before = process.env.PYTHONOPTIMIZE;
  try {
    process.env.PYTHONOPTIMIZE = '1';
    await assert.rejects(f.verify());
  } finally {
    if (before === undefined) delete process.env.PYTHONOPTIMIZE;
    else process.env.PYTHONOPTIMIZE = before;
  }
});
