import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { downloadCandidateArchive, extractCandidateArchive } from './candidate-archive.mjs';

const encrypted = [
  { name: 'retention.json', content: '{"authored":"retention"}' },
  { name: 'index.enc.json', content: '{"authored":"maintainer ciphertext"}' },
  { name: 'cloud-index.enc.json', content: '{"authored":"cloud ciphertext"}' },
  { name: 'payload-00.bin', content: 'AUTHORED ENCRYPTED PAYLOAD' },
];
const qualified = [
  { name: 'desktop-artifacts.json', content: '{"authored":"artifact manifest"}' },
  { name: 'SHA256SUMS', content: 'authored checksums' },
  { name: 'Reader-1.2.3-linux-x64-core.AppImage', content: 'AUTHORED INSTALLER BYTES' },
];
function archiveFixture(t, entries = encrypted) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'reader-candidate-archive-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = path.join(root, 'original.zip'), output = path.join(root, 'extracted');
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', `
import json,stat,sys,zipfile
with zipfile.ZipFile(sys.argv[1],'x') as archive:
 for row in json.loads(sys.argv[2]):
  info=zipfile.ZipInfo(row['name']);info.create_system=3
  mode=(stat.S_IFLNK|0o777) if row.get('link') else (stat.S_IFDIR|0o700) if row.get('directory') else (stat.S_IFREG|0o600)
  info.external_attr=mode<<16
  info.compress_type=zipfile.ZIP_STORED if row.get('stored') else zipfile.ZIP_DEFLATED
  archive.writestr(info,row.get('content','').encode())
`, archive, JSON.stringify(entries)], { stdio: ['ignore', 'pipe', 'pipe'] });
  return { root, archive, output };
}
for (const [kind, rows] of [['encrypted', encrypted], ['qualified', qualified]]) {
  test(`${kind}: real authored ZIP is flattened into an exclusive private directory`, t => {
    const f = archiveFixture(t, rows);
    extractCandidateArchive(f.archive, f.output, kind);
    for (const row of rows) assert.equal(readFileSync(path.join(f.output, row.name), 'utf8'), row.content);
    assert.throws(() => extractCandidateArchive(f.archive, f.output, kind));
    for (const row of rows) assert.equal(readFileSync(path.join(f.output, row.name), 'utf8'), row.content);
  });
}

test('archive members reject traversal, absolute paths, links, devices, directories and duplicate aliases', t => {
  for (const name of ['../outside', '/outside', 'C:outside', 'nested/payload-01.bin', 'nested\\payload-01.bin', 'CON.bin', 'LPT1.json', 'payload-01.bin.', 'payload-01.bin ', '载荷.bin']) {
    const f = archiveFixture(t, [...encrypted, { name, content: 'AUTHORED INVALID MEMBER' }]);
    assert.throws(() => extractCandidateArchive(f.archive, f.output, 'encrypted'));
    assert.equal(existsSync(f.output), false); assert.equal(existsSync(path.join(f.root, 'outside')), false);
  }
  for (const row of [{ name: 'payload-01.bin', content: 'outside', link: true }, { name: 'payload-01.bin/', content: 'dir', directory: true }]) {
    const f = archiveFixture(t, [...encrypted, row]);
    assert.throws(() => extractCandidateArchive(f.archive, f.output, 'encrypted')); assert.equal(existsSync(f.output), false);
  }
  for (const rows of [[...encrypted, { ...encrypted[0] }], [...qualified, { name: 'Reader-A.exe', content: 'first' }, { name: 'Reader-a.exe', content: 'alias' }]]) {
    const f = archiveFixture(t, rows);
    assert.throws(() => extractCandidateArchive(f.archive, f.output, rows[0].name === 'retention.json' ? 'encrypted' : 'qualified'));
    assert.equal(existsSync(f.output), false);
  }
});

test('truncated or overfull archives and extra unapproved files leave no partial extraction', t => {
  const truncated = archiveFixture(t); truncateSync(truncated.archive, readFileSync(truncated.archive).length - 12);
  assert.throws(() => extractCandidateArchive(truncated.archive, truncated.output, 'encrypted'));
  assert.equal(existsSync(truncated.output), false);
  for (const rows of [[], encrypted.filter(row => row.name !== 'cloud-index.enc.json'), [...encrypted, { name: 'source.mjs', content: 'PRIVATE SOURCE MUST NOT EXTRACT' }],
    [...encrypted, ...Array.from({ length: 67 }, (_, i) => ({ name: `payload-${String(i + 1).padStart(2, '0')}.bin`, content: 'extra' }))]]) {
    const f = archiveFixture(t, rows); assert.throws(() => extractCandidateArchive(f.archive, f.output, 'encrypted'));
    assert.equal(existsSync(f.output), false);
  }
});

test('Python optimization settings cannot disable the actual member validation', t => {
  const f = archiveFixture(t, [...encrypted, { name: '../outside', content: 'AUTHORED INVALID' }]);
  const before = process.env.PYTHONOPTIMIZE;
  try { process.env.PYTHONOPTIMIZE = '1'; assert.throws(() => extractCandidateArchive(f.archive, f.output, 'encrypted')); }
  finally { if (before === undefined) delete process.env.PYTHONOPTIMIZE; else process.env.PYTHONOPTIMIZE = before; }
  assert.equal(existsSync(path.join(f.root, 'outside')), false);
});

test('streamed artifact download validates size, digest and nonzero command failure without write retries', async t => {
  if (process.platform === 'win32') return t.skip('POSIX executable transport fixture; ZIP parsing is tested on all hosts');
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'reader-candidate-download-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin'); mkdirSync(bin);
  const gh = path.join(bin, 'gh');
  writeFileSync(gh, `#!${process.execPath}\nimport fs from 'node:fs';\nfs.appendFileSync(process.env.AUTHORED_GH_MARKER,'called\\n');\nconst n=Number(process.env.AUTHORED_GH_BYTES),chunk=Buffer.alloc(65536,97);\nfor(let i=0;i<n;i+=chunk.length)process.stdout.write(chunk.subarray(0,Math.min(chunk.length,n-i)));\nif(process.env.AUTHORED_GH_FAILURE)process.exitCode=7;\n`);
  chmodSync(gh, 0o755);
  const marker = path.join(root, 'calls'), bytes = 12 * 1024 * 1024;
  const artifact = { id: 123, size_in_bytes: bytes, digest: `sha256:${createHash('sha256').update(Buffer.alloc(bytes, 97)).digest('hex')}` };
  const before = Object.fromEntries(['PATH', 'AUTHORED_GH_MARKER', 'AUTHORED_GH_BYTES', 'AUTHORED_GH_FAILURE'].map(key => [key, process.env[key]]));
  try {
    process.env.PATH = `${bin}${path.delimiter}${before.PATH}`;
    process.env.AUTHORED_GH_MARKER = marker; process.env.AUTHORED_GH_BYTES = String(bytes); delete process.env.AUTHORED_GH_FAILURE;
    const output = path.join(root, 'download.zip'); await downloadCandidateArchive(artifact, output);
    assert.equal(readFileSync(output).length, bytes);
    for (const change of ['truncated', 'oversized', 'digest', 'failure']) {
      process.env.AUTHORED_GH_BYTES = String(change === 'truncated' ? bytes - 1 : change === 'oversized' ? bytes + 1 : bytes);
      if (change === 'failure') process.env.AUTHORED_GH_FAILURE = 'true'; else delete process.env.AUTHORED_GH_FAILURE;
      const destination = path.join(root, change);
      await assert.rejects(downloadCandidateArchive(change === 'digest' ? { ...artifact, digest: `sha256:${'0'.repeat(64)}` } : artifact, destination));
      assert.equal(existsSync(destination), false);
    }
    delete process.env.AUTHORED_GH_FAILURE; process.env.AUTHORED_GH_BYTES = String(bytes);
    const calls = readFileSync(marker, 'utf8').trim().split('\n').length;
    await assert.rejects(downloadCandidateArchive(artifact, output));
    assert.equal(readFileSync(output).length, bytes, 'Existing output belongs to the caller and must survive EEXIST');
    assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, calls, 'Exclusive output must be checked before starting transport');
    assert.equal(calls, 5, 'No read attempt silently retries the command');
  } finally {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
