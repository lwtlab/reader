import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { openReleaseTransaction, cloneOrCopy } from './release-transaction.mjs';
import { scanReleasePrivacy } from './release-privacy.mjs';

const delivery = path.resolve(import.meta.dirname, '..');
const projectDir = process.env.READER_PRIVACY_TOOLS || path.resolve(delivery, '../../apps/reader');
const options = { projectDir, profile: 'desktop', plainFile: true };
const identity = { product: 'desktop', source: 'authored-synthetic', version: '1.2.3' };
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'reader-transaction-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const zip = path.join(dir, 'authored.zip');
  execFileSync('python3', ['-c', "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w') as z:z.writestr('authored.txt','Original synthetic public payload.')", zip]);
  const files = [{ file: zip }, { name: 'release-notes.md', content: Buffer.from('Original synthetic release notes.\n') }, { name: 'reader-release.json', content: Buffer.from('{"authored":"synthetic"}\n') }];
  return { dir, stateDir: path.join(dir, 'state'), zip, files };
}

test('real ZIP, notes and manifest scan once; reopened exact stage reuses original reports without scanning', async t => {
  const f = fixture(t), before = readFileSync(f.zip), sourceStat = lstatSync(f.zip); let calls = 0;
  const audit = async (...args) => { calls++; return scanReleasePrivacy(...args); };
  let tx = await openReleaseTransaction({ ...f, identity, audit });
  try {
    for (const file of tx.files) assert.equal((await tx.audit(file.file, options)).status, 'PASS');
    assert.equal(calls, 3);
    assert.notEqual(lstatSync(tx.files[0].file).ino, sourceStat.ino);
  } finally { tx.close(); }
  const reports = readdirSync(path.join(f.stateDir, 'audits')).filter(n => n.endsWith('.report.json')).map(n => ({ name: n, sha256: sha(path.join(f.stateDir, 'audits', n)) }));
  assert.equal(reports.length, 3);
  tx = await openReleaseTransaction({ ...f, identity, audit });
  try { for (const file of tx.files) await tx.audit(file.file, options); } finally { tx.close(); }
  assert.equal(calls, 3);
  for (const r of reports) assert.equal(sha(path.join(f.stateDir, 'audits', r.name)), r.sha256);
  assert(readFileSync(f.zip).equals(before)); assert.equal(lstatSync(f.zip).mode, sourceStat.mode);
  const events = readFileSync(path.join(f.stateDir, 'audit-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(e => e.freshScannerInvoked), [true, true, true, false, false, false]);
});

test('input identity/content/stage changes and unknown state fail closed without overwriting originals', async t => {
  const f = fixture(t); let tx = await openReleaseTransaction({ ...f, identity }); const staged = tx.files[0].file; tx.close();
  await assert.rejects(openReleaseTransaction({ ...f, identity: { ...identity, version: '1.2.4' } }), /identity or input bytes differ/);
  await assert.rejects(openReleaseTransaction({ ...f, identity, files: [...f.files.slice(0, 2), { name: 'reader-release.json', content: Buffer.from('{}') }] }), /identity or input bytes differ/);
  writeFileSync(f.zip, 'changed source'); await assert.rejects(openReleaseTransaction({ ...f, identity }), /identity or input bytes differ/);
  const unowned = path.join(f.dir, 'unowned'); mkdirSync(unowned); writeFileSync(path.join(unowned, 'other.txt'), 'original');
  await assert.rejects(openReleaseTransaction({ stateDir: unowned, identity, files: f.files })); assert.equal(readFileSync(path.join(unowned, 'other.txt'), 'utf8'), 'original');
  assert.notEqual(readFileSync(staged, 'utf8'), 'changed source');
});

test('lock, regular files, readonly stage and exact original report hash are enforced', async t => {
  const f = fixture(t); let tx = await openReleaseTransaction({ ...f, identity });
  await assert.rejects(openReleaseTransaction({ ...f, identity }), /owner is alive/);
  const file = tx.files[1].file; await tx.audit(file, options);
  const auditDir = path.join(f.stateDir, 'audits'), report = path.join(auditDir, readdirSync(auditDir).find(n => n.endsWith('.report.json')));
  writeFileSync(report, readFileSync(report, 'utf8') + '\n'); await assert.rejects(tx.audit(file, options)); tx.close();
  chmodSync(file, 0o600); writeFileSync(file, 'changed stage');
  await assert.rejects(openReleaseTransaction({ ...f, identity }), /Staged bytes differ/);
  if (process.platform !== 'win32') {
    const alias = path.join(f.dir, 'alias.zip'); symlinkSync(f.zip, alias);
    await assert.rejects(openReleaseTransaction({ stateDir: path.join(f.dir, 'alias-state'), identity, files: [{ file: alias }] }), /non-symlink/);
  }
});

test('real scanner FAIL is retained and is never cached as PASS', async t => {
  const f = fixture(t), token = ['ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('');
  f.files[1] = { name: 'release-notes.md', content: Buffer.from(token) };
  const tx = await openReleaseTransaction({ ...f, identity });
  try {
    await assert.rejects(tx.audit(tx.files[1].file, options));
    await assert.rejects(tx.audit(tx.files[1].file, options));
    const reports = readdirSync(path.join(f.stateDir, 'audits')).filter(n => n.endsWith('.report.json'));
    assert.equal(reports.length, 2); for (const report of reports) assert.equal(JSON.parse(readFileSync(path.join(f.stateDir, 'audits', report))).status, 'FAIL');
    assert.equal(readdirSync(path.join(f.stateDir, 'audits')).filter(n => /^[a-f0-9]{64}\.json$/.test(n)).length, 0);
  } finally { tx.close(); }
});

test('policy/profile changes use actual new scans; prior real reports remain unchanged', async t => {
  const f = fixture(t), repo = path.join(f.dir, 'standalone'), scripts = path.join(repo, 'scripts'); mkdirSync(path.join(scripts, 'release'), { recursive: true });
  for (const name of ['release-transaction.mjs', 'release-privacy.mjs', 'release/privacy-gitleaks.toml', 'release/privacy-public-data.json', 'release/hermes-strings.mjs']) copyFileSync(path.join(delivery, 'scripts', name), path.join(scripts, name));
  const module = await import(pathToFileURL(path.join(scripts, 'release-transaction.mjs')));
  let tx = await module.openReleaseTransaction({ ...f, identity });
  try { await tx.audit(tx.files[1].file, options); } finally { tx.close(); }
  const auditDir = path.join(f.stateDir, 'audits'), original = readdirSync(auditDir).filter(n => n.endsWith('.report.json')).map(n => ({ file: n, sha256: sha(path.join(auditDir, n)) }));
  const policy = path.join(scripts, 'release/privacy-gitleaks.toml'); writeFileSync(policy, readFileSync(policy, 'utf8') + '\n# Authored policy-identity change.\n');
  tx = await module.openReleaseTransaction({ ...f, identity });
  try { await tx.audit(tx.files[1].file, options); await tx.audit(tx.files[1].file, { ...options, profile: 'generic' }); } finally { tx.close(); }
  assert.equal(readdirSync(auditDir).filter(n => n.endsWith('.report.json')).length, 3);
  for (const row of original) assert.equal(sha(path.join(auditDir, row.file)), row.sha256);
});

// The child creates the real transaction and is killed without close(), as a crashed CLI would be.
test('hard-exited same-host owner resumes; live, PID-reused-live and foreign-host locks refuse', async t => {
  const f = fixture(t), moduleUrl = pathToFileURL(path.join(import.meta.dirname, 'release-transaction.mjs')).href;
  const onlyFile = [{ file: f.zip }];
  const script = `import{openReleaseTransaction}from${JSON.stringify(moduleUrl)};await openReleaseTransaction(JSON.parse(process.argv[1]));console.log('READY');setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify({ stateDir: f.stateDir, identity, files: onlyFile })], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); child.once('exit', code => { if (code) reject(Error('Owned fixture child failed')); }); });
  await assert.rejects(openReleaseTransaction({ stateDir: f.stateDir, identity, files: onlyFile }), /owner is alive/);
  const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await exited;
  const tx = await openReleaseTransaction({ stateDir: f.stateDir, identity, files: onlyFile }); tx.close();
  assert.equal(readdirSync(f.stateDir).filter(n => n.startsWith('stale-lock-')).length, 1);
  const lock = path.join(f.stateDir, 'transaction.lock');
  writeFileSync(lock, JSON.stringify({ pid: process.pid, owner: 'authored-live-pid', hostname: hostname() }));
  await assert.rejects(openReleaseTransaction({ stateDir: f.stateDir, identity, files: onlyFile }), /owner is alive/);
  writeFileSync(lock, JSON.stringify({ pid: child.pid, owner: 'authored-foreign-host', hostname: hostname() + '-other' }));
  await assert.rejects(openReleaseTransaction({ stateDir: f.stateDir, identity, files: onlyFile }), /Cross-host/);
});

test('actual small-file native clone/copy is independent, source-preserving and never overwrites an occupied target', t => {
  const f = fixture(t), target = path.join(f.dir, 'independent.zip'), original = readFileSync(f.zip), before = lstatSync(f.zip);
  const result = cloneOrCopy(f.zip, target);
  if (process.platform === 'darwin') assert.equal(result.method, 'clone', 'Actual Mac clone capability must be demonstrated');
  assert(readFileSync(target).equals(original)); assert(readFileSync(f.zip).equals(original)); assert.notEqual(lstatSync(target).ino, before.ino);
  assert.throws(() => cloneOrCopy(f.zip, target), /occupied/); assert(readFileSync(target).equals(original));
  chmodSync(target, 0o600); writeFileSync(target, 'changed independent stage'); assert(readFileSync(f.zip).equals(original));
});

test('unsupported clone falls back only after space budgeting; failures or partial targets do not silently copy', t => {
  const f = fixture(t), target = path.join(f.dir, 'fallback.zip'), original = readFileSync(f.zip); let probes = 0;
  const unsupported = () => { probes++; const error = Error('Authored unsupported capability'); error.code = 'ENOTSUP'; throw error; };
  assert.deepEqual(cloneOrCopy(f.zip, target, { clone: unsupported, availableBytes: () => 64n * 1024n * 1024n }), { method: 'copy' });
  assert.equal(probes, 1); assert(readFileSync(target).equals(original)); assert.notEqual(lstatSync(target).ino, lstatSync(f.zip).ino);
  const low = path.join(f.dir, 'low-space.zip'); assert.throws(() => cloneOrCopy(f.zip, low, { clone: unsupported, availableBytes: () => 0n }), /Insufficient free space/);
  const denied = path.join(f.dir, 'denied.zip'); const error = Object.assign(Error('Authored permission failure'), { code: 'EACCES' });
  assert.throws(() => cloneOrCopy(f.zip, denied, { clone: () => { throw error; } }), value => value === error);
  let attempts = 0; const partial = path.join(f.dir, 'partial.zip');
  const partialClone = (source, destination) => {
    if (++attempts === 1) { copyFileSync(source, destination); return; }
    writeFileSync(destination, 'Authored partial failed clone', { flag: 'wx' });
    const failure = Error('Authored partial unsupported clone'); failure.code = 'ENOTSUP'; throw failure;
  };
  assert.throws(() => cloneOrCopy(f.zip, partial, { clone: partialClone }), /occupied/);
  assert.equal(readFileSync(partial, 'utf8'), 'Authored partial failed clone');
  assert(readFileSync(f.zip).equals(original));
});

test('real child killed before descriptor or pending publication resumes only the same owned initialization', async t => {
  for (const phase of ['source', 'pending']) {
    const f = fixture(t), files = [{ file: f.zip }], moduleUrl = pathToFileURL(path.join(import.meta.dirname, 'release-transaction.mjs')).href;
    const script = `import fs from 'node:fs';import{syncBuiltinESMExports}from'node:module';
setInterval(()=>{},1000);const [input,phase]=process.argv.slice(1),args=JSON.parse(input),original=fs.promises.open;
fs.promises.open=async function(file,...rest){if((phase==='source'&&file===args.files[0].file)||(phase==='pending'&&String(file).endsWith('.pending'))){if(phase==='pending'){fs.chmodSync(file,0o600);fs.writeFileSync(file,'Authored interrupted partial copy');}fs.writeSync(1,'PAUSED\\n');return new Promise(()=>{});}return original.call(this,file,...rest);};syncBuiltinESMExports();
const{openReleaseTransaction}=await import(${JSON.stringify(moduleUrl)});await openReleaseTransaction(args);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify({ stateDir: f.stateDir, identity, files }), phase], { stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }; t.after(kill);
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(Error('Owned initialization pause was not reached')), 5000); child.stdout.once('data', () => { clearTimeout(timer); resolve(); }); child.once('error', reject); child.once('exit', () => { clearTimeout(timer); reject(Error('Owned initialization child exited before pause')); }); });
    assert.equal(JSON.parse(readFileSync(path.join(f.stateDir, 'initialization.json'))).kind, 'reader-release-transaction-initialization');
    if (phase === 'source') assert(!readdirSync(f.stateDir).includes('transaction.json'));
    assert.deepEqual(readdirSync(path.join(f.stateDir, 'stage')), []);
    const pendingBefore = readdirSync(path.join(f.stateDir, 'pending'));
    if (phase === 'pending') assert.equal(pendingBefore.length, 1);
    const exit = new Promise(resolve => child.once('exit', resolve)); kill(); await exit;
    await assert.rejects(openReleaseTransaction({ stateDir: f.stateDir, identity: { ...identity, version: '1.2.4' }, files }), /identity or input bytes differ/);
    const transaction = await openReleaseTransaction({ stateDir: f.stateDir, identity, files });
    assert(readFileSync(transaction.files[0].file).equals(readFileSync(f.zip))); transaction.close();
    for (const name of pendingBefore) assert.equal(readFileSync(path.join(f.stateDir, 'pending', name), 'utf8'), 'Authored interrupted partial copy');
  }
});

test('ordinary missing input preserves owned initialization and resumes when that intended file becomes available', async t => {
  const f = fixture(t), file = path.join(f.dir, 'later.zip'), files = [{ file }];
  await assert.rejects(openReleaseTransaction({ stateDir: f.stateDir, identity, files }), { code: 'ENOENT' });
  assert(readdirSync(f.stateDir).includes('initialization.json')); assert(!readdirSync(f.stateDir).includes('transaction.json'));
  copyFileSync(f.zip, file);
  const transaction = await openReleaseTransaction({ stateDir: f.stateDir, identity, files });
  assert(readFileSync(transaction.files[0].file).equals(readFileSync(f.zip))); transaction.close();
  // A prior completed state without the new marker is not poisoned by a bad resume.
  rmSync(path.join(f.stateDir, 'initialization.json'));
  await assert.rejects(openReleaseTransaction({ stateDir: f.stateDir, identity: { ...identity, version: '1.2.4' }, files }), /identity or input bytes differ/);
  const legacy = await openReleaseTransaction({ stateDir: f.stateDir, identity, files }); legacy.close();
});
