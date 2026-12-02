import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { auditRuntimeCache, cacheGeneration, createReceipt, producerProof, RUNTIME_STEPS, trustRuntimeCache, validateIdentity, verifyProducer, writeAuditedReceipt } from './desktop-native-runtime-cache.mjs';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const json = value => JSON.stringify(value, null, 2) + '\n';
const projectDir = process.env.READER_PRIVACY_TOOLS || path.resolve(import.meta.dirname, '../../../apps/reader');
const helper = path.join(import.meta.dirname, 'desktop-native-runtime-cache.mjs');
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'reader-native-bridge-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const compiler = { schemaVersion: 1, platform: 'linux', arch: 'x64', backend: 'cpu', authored: 'synthetic-compiler-contract' }, inputs = { 'native/authored-runtime.cpp': hash('Authored source input, never product code'), 'native/Adapter.cpp': hash('Authored mixed-case adapter'), 'native/CMakeLists.txt': hash('Authored mixed-case build input') }, upstream = 'b'.repeat(40);
  const inputKey = hash(canonical({ inputs, upstream, platform: 'linux', arch: 'x64', backend: 'cpu' })), toolchain = hash(canonical(compiler));
  const identity = { schemaVersion: 1, kind: 'reader-native-runtime-identity', target: 'desktop-linux-x64', backend: 'cpu', sourceSha: 'a'.repeat(40), upstream, inputs, inputKey, inputIdentity: { inputs, upstream, platform: 'linux', arch: 'x64', backend: 'cpu' }, toolchain, key: hash(JSON.stringify({ schemaVersion: 1, inputKey, toolchain })), compiler };
  const producer = { schemaVersion: 1, kind: 'reader-native-runtime-cache-trust', repository: 'lwtlab/reader', workflow: '.github/workflows/desktop-candidates.yml', workflowSha: 'c'.repeat(40), sourceSha: identity.sourceSha, runId: 17, attempt: 1, ref: 'refs/heads/main', event: 'workflow_dispatch', writerVerified: true, key: identity.key };
  const cache = path.join(dir, 'cache'), decoded = cache + '.native'; mkdirSync(cache); mkdirSync(decoded);
  writeFileSync(path.join(decoded, 'authored.txt'), 'Authored native decoded scope.\n');
  writeFileSync(path.join(decoded, 'native-runtime.json'), json({ schemaVersion: 1, kind: 'reader-native-runtime-kit', sourceSha: identity.sourceSha, key: identity.key, inputKey: identity.inputKey, inputIdentity: { inputs, upstream, platform: 'linux', arch: 'x64', backend: 'cpu' }, toolchain: identity.toolchain, target: identity.target, backend: identity.backend, files: [{ file: 'authored.txt', mode: 0o644, bytes: 30, sha256: hash('Authored native decoded scope.\n') }] }));
  // Authored two-file fixture in the existing engine-cache length-delimited format.
  const rows = ['authored.txt', 'native-runtime.json'].map(file => ({ file, bytes: readFileSync(path.join(decoded, file)).length, mode: 0o644, sha256: hash(readFileSync(path.join(decoded, file))) }));
  const header = Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'reader-engine-cache-archive', files: rows }) + '\n'), prefix = Buffer.alloc(4); prefix.writeUInt32BE(header.length);
  const bytes = gzipSync(Buffer.concat([prefix, header, ...rows.map(row => readFileSync(path.join(decoded, row.file)))]));
  const archive = { schemaVersion: 1, kind: 'reader-engine-cache', status: 'HIT', target: identity.target, inputKey, inputIdentity: { inputs, upstream, platform: 'linux', arch: 'x64', backend: 'cpu' }, toolchain, key: identity.key, sourceSha: identity.sourceSha, bytes: bytes.length, sha256: hash(bytes) };
  writeFileSync(path.join(cache, identity.key + '.bin.gz'), bytes); writeFileSync(path.join(cache, identity.key + '.json'), json(archive));
  writeFileSync(path.join(cache, 'native-runtime-cache.json'), json({ schemaVersion: 1, kind: 'reader-native-runtime-cache', identity, archive, producer }));
  const run = { id: 17, run_attempt: 1, repository: { full_name: 'lwtlab/reader' }, head_repository: { full_name: 'lwtlab/reader' }, path: producer.workflow, event: 'workflow_dispatch', head_branch: 'main', head_sha: producer.workflowSha, status: 'completed', conclusion: 'failure' };
  const job = { id: 71, name: 'compile-linux-x64', run_id: 17, run_attempt: 1, head_sha: producer.workflowSha, status: 'completed', conclusion: 'failure', steps: [...RUNTIME_STEPS.map((name, i) => ({ name, number: i + 1, status: 'completed', conclusion: 'success' })), { name: 'Later unrelated authored app failure', number: 6, status: 'completed', conclusion: 'failure' }] };
  const api = { artifact: null, calls: [], async get(endpoint) { this.calls.push(endpoint); if (endpoint.includes('/jobs?')) return { total_count: 1, jobs: [job] }; if (endpoint.includes('/artifacts?')) return { total_count: this.artifact ? 1 : 0, artifacts: this.artifact ? [this.artifact] : [] }; assert.equal(endpoint, 'repos/lwtlab/reader/actions/runs/17/attempts/1'); return run; } };
  const identityFile = path.join(dir, 'identity.json'); writeFileSync(identityFile, json(identity));
  return { dir, cache, decoded, identity, identityFile, producer, archive, run, job, api, get: api.get.bind(api) };
}
function zipReceipt(f, receipt, entries = ['native-runtime-receipt.json']) {
  const original = path.join(f.dir, 'receipt-input.json'), zip = path.join(f.dir, 'receipt.zip'); writeFileSync(original, json(receipt));
  execFileSync('python3', ['-c', "import sys,zipfile,json\nwith zipfile.ZipFile(sys.argv[1],'w') as z:\n for name in json.loads(sys.argv[3]):z.writestr(name,open(sys.argv[2],'rb').read())", zip, original, JSON.stringify(entries)]);
  const bytes = readFileSync(zip); f.api.artifact = { id: 51, name: 'reader-native-runtime-receipt-linux-x64-17-1', expired: false, size_in_bytes: bytes.length, digest: 'sha256:' + hash(bytes), workflow_run: { id: 17, head_sha: f.producer.workflowSha } }; return bytes;
}

test('producer identity uses actual main/manual run, exact compile job and completed prepare scope', async t => {
  const f = fixture(t), env = { GITHUB_REPOSITORY: 'lwtlab/reader', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: f.producer.workflowSha, SOURCE_REF: f.identity.sourceSha, GITHUB_RUN_ID: '17', GITHUB_RUN_ATTEMPT: '1' };
  assert.deepEqual(await producerProof(f.identity, 'linux-x64', env, f.get), f.producer);
  assert.throws(() => validateIdentity({ ...f.identity, key: '0'.repeat(64) }));
  for (const change of [{ GITHUB_REF: 'refs/heads/foreign' }, { GITHUB_EVENT_NAME: 'pull_request' }, { SOURCE_REF: 'd'.repeat(40) }]) await assert.rejects(producerProof(f.identity, 'linux-x64', { ...env, ...change }, f.get));
  for (const [field, value] of [['head_branch', 'foreign'], ['path', '.github/workflows/untrusted.yml'], ['head_sha', 'd'.repeat(40)], ['event', 'schedule']]) { const old = f.run[field]; f.run[field] = value; await assert.rejects(verifyProducer(f.producer, f.identity, f.get)); f.run[field] = old; }
  f.job.steps[0].conclusion = 'skipped'; await assert.rejects(verifyProducer(f.producer, f.identity, f.get, 'prepared'));
});

test('live producer waits only for the exact predecessor to become successful', async t => {
  const f = fixture(t), env = { GITHUB_REPOSITORY: 'lwtlab/reader', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: f.producer.workflowSha, SOURCE_REF: f.identity.sourceSha, GITHUB_RUN_ID: '17', GITHUB_RUN_ATTEMPT: '1' };
  for (const status of ['pending', 'queued', 'in_progress']) {
    let reads = 0; const pauses = [];
    const get = async endpoint => {
      if (!endpoint.includes('/jobs?')) return f.get(endpoint);
      const job = structuredClone(f.job); if (++reads === 1) Object.assign(job.steps[0], { status, conclusion: null });
      return { total_count: 1, jobs: [job] };
    };
    assert.deepEqual(await producerProof(f.identity, 'linux-x64', env, get, { pause: async ms => { pauses.push(ms); } }), f.producer);
    assert.equal(reads, 2); assert.deepEqual(pauses, [1000]);
  }
});

test('live producer bounds pending observations and rejects terminal or changed identity immediately', async t => {
  const f = fixture(t);
  async function rejected(change, code, expectedReads, expectedPauses, phase = 'prepared') {
    let reads = 0; const pauses = [];
    const get = async endpoint => {
      if (!endpoint.includes('/jobs?')) return f.get(endpoint);
      const jobs = [structuredClone(f.job)]; change(jobs, ++reads); return { total_count: jobs.length, jobs };
    };
    await assert.rejects(verifyProducer(f.producer, f.identity, get, phase, { pause: async ms => { pauses.push(ms); } }), error => error.failureCode === code);
    assert.equal(reads, expectedReads); assert.deepEqual(pauses, expectedPauses);
  }
  await rejected(jobs => Object.assign(jobs[0].steps[0], { status: 'in_progress', conclusion: null }), 'STEP', 4, [1000, 2000, 3000]);
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'timed_out', null]) await rejected(jobs => { jobs[0].steps[0].conclusion = conclusion; }, 'STEP', 1, []);
  await rejected(jobs => Object.assign(jobs[0].steps[0], { status: 'queued', conclusion: 'success' }), 'STEP', 1, []);
  await rejected(jobs => { jobs[0].steps.shift(); }, 'STEP', 1, []);
  await rejected(jobs => { jobs[0].steps.push(structuredClone(jobs[0].steps[0])); }, 'STEP', 1, []);
  for (const [field, value] of [['run_id', 18], ['run_attempt', 2], ['head_sha', 'd'.repeat(40)]]) await rejected(jobs => { jobs[0][field] = value; }, 'JOB', 1, []);
  await rejected(jobs => { jobs.push(structuredClone(jobs[0])); jobs[1].id++; }, 'JOB', 1, []);
  await rejected((jobs, read) => { if (read === 1) Object.assign(jobs[0].steps[0], { status: 'queued', conclusion: null }); else jobs[0].id++; }, 'JOB', 2, [1000]);
  await rejected((jobs, read) => Object.assign(jobs[0].steps[0], read === 1 ? { status: 'queued', conclusion: null } : { status: 'completed', conclusion: 'failure' }), 'STEP', 2, [1000]);
  await rejected(jobs => { Object.assign(jobs[0].steps[0], { status: 'queued', conclusion: null }); jobs[0].steps[2].conclusion = 'failure'; }, 'STEP', 1, [], 'audited');
});

test('producer failures identify a finite layer without exposing raw environment or API values', async t => {
  const f = fixture(t), secret = 'authored-private-environment-value', env = { GITHUB_REPOSITORY: 'lwtlab/reader', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: f.producer.workflowSha, SOURCE_REF: f.identity.sourceSha, GITHUB_RUN_ID: '17', GITHUB_RUN_ATTEMPT: '1' };
  const rejects = async (promise, code) => assert.rejects(promise, error => error.failureCode === code && !error.message.includes(secret));
  await rejects(producerProof({ ...f.identity, key: '0'.repeat(64) }, 'linux-x64', env, f.get), 'IDENTITY');
  await rejects(producerProof(f.identity, 'linux-x64', { ...env, SOURCE_REF: secret }, f.get), 'ENV');
  let jobReads = 0;
  await rejects(verifyProducer(f.producer, f.identity, async endpoint => { if (endpoint.includes('/jobs?')) jobReads++; return { ...f.run, head_sha: 'd'.repeat(40) }; }), 'RUN'); assert.equal(jobReads, 0);
  await rejects(verifyProducer(f.producer, f.identity, async () => { throw Error(secret); }), 'API');
  const result = spawnSync(process.execPath, [helper, 'producer', '--identity', f.identityFile, '--target', 'linux-x64', '--output', path.join(f.dir, 'never-created-proof.json')], { encoding: 'utf8', timeout: 10000, env: { ...process.env, ...env, SOURCE_REF: secret, GH_TOKEN: '', GITHUB_TOKEN: '' } });
  assert.notEqual(result.status, 0); const diagnostic = JSON.parse(result.stderr.trim());
  assert.deepEqual(Object.keys(diagnostic).sort(), ['status', 'failureCode', 'reason'].sort()); assert.equal(diagnostic.status, 'REJECTED'); assert.equal(diagnostic.failureCode, 'ENV');
  assert(!result.stderr.includes(secret)); assert(!result.stderr.includes(f.dir)); assert(!result.stdout.includes(secret));
});

test('four actual privacy scans bind exported bytes and decoded tree, then independent ZIP/API proof trusts provenance without asserting a HIT', async t => {
  const f = fixture(t), audits = path.join(f.dir, 'audits');
  await auditRuntimeCache({ cache: f.cache, decoded: f.decoded, output: audits, projectDir });
  const receipt = await createReceipt({ identity: f.identity, cache: f.cache, auditDir: audits, get: f.get });
  assert.equal(receipt.privacy.reports.length, 4); assert(receipt.privacy.reports.every(row => row.filesScanned > 0));
  const receiptDir = path.join(f.dir, 'receipt-artifact'); await writeAuditedReceipt({ receipt, output: receiptDir, projectDir });
  assert.equal(JSON.parse(readFileSync(receiptDir + '.privacy.json')).status, 'PASS');
  const bytes = zipReceipt(f, receipt);
  const result = await trustRuntimeCache({ identity: f.identity, cache: f.cache, get: f.get, download: async artifact => { assert.equal(artifact.id, 51); return bytes; } });
  assert.deepEqual(result, { status: 'TRUSTED', proof: { ...f.producer, archiveSha256: f.archive.sha256 } });
  assert(!JSON.stringify(receipt).includes(f.dir)); assert(!JSON.stringify(receipt).includes('Authored source input, never product code')); assert.deepEqual(receipt.inputIdentity.inputs, f.identity.inputs);
  for (const step of [1, 2, 3, 4]) { const old = f.job.steps[step].conclusion; f.job.steps[step].conclusion = 'failure'; await assert.rejects(trustRuntimeCache({ identity: f.identity, cache: f.cache, get: f.get, download: async () => bytes })); f.job.steps[step].conclusion = old; }
  const corrupt = Buffer.from(bytes), dataOffset = 30 + corrupt.readUInt16LE(26) + corrupt.readUInt16LE(28); corrupt[dataOffset + 3] ^= 1;
  f.api.artifact.digest = 'sha256:' + hash(corrupt);
  await assert.rejects(trustRuntimeCache({ identity: f.identity, cache: f.cache, get: f.get, download: async () => corrupt }), 'Exact ZIP digest alone cannot replace member CRC validation');
  f.api.artifact.digest = 'sha256:' + hash(bytes);
  const oldDigest = f.api.artifact.digest; f.api.artifact.digest = 'sha256:' + '0'.repeat(64); await assert.rejects(trustRuntimeCache({ identity: f.identity, cache: f.cache, get: f.get, download: async () => bytes })); f.api.artifact.digest = oldDigest;
  const extra = zipReceipt(f, receipt, ['native-runtime-receipt.json', 'unlisted.json']); await assert.rejects(trustRuntimeCache({ identity: f.identity, cache: f.cache, get: f.get, download: async () => extra }));
  const changed = structuredClone(receipt); changed.archiveSha256 = '0'.repeat(64); const changedBytes = zipReceipt(f, changed); await assert.rejects(trustRuntimeCache({ identity: f.identity, cache: f.cache, get: f.get, download: async () => changedBytes }));
});

test('cache absence is MISS, malformed bytes and changed decoded/report data reject rather than silent fallback', async t => {
  const f = fixture(t); assert.deepEqual(await trustRuntimeCache({ identity: f.identity, cache: path.join(f.dir, 'absent'), get: async () => { throw Error('No API for a miss'); } }), { status: 'MISS' });
  const audits = path.join(f.dir, 'audits'); await auditRuntimeCache({ cache: f.cache, decoded: f.decoded, output: audits, projectDir });
  const report = path.join(audits, 'decoded.json'), originalReport = readFileSync(report); const broken = JSON.parse(originalReport); broken.status = 'FAIL'; writeFileSync(report, json(broken)); await assert.rejects(createReceipt({ identity: f.identity, cache: f.cache, auditDir: audits, get: f.get })); writeFileSync(report, originalReport);
  writeFileSync(path.join(f.decoded, 'authored.txt'), 'Authored altered decoded bytes'); await assert.rejects(createReceipt({ identity: f.identity, cache: f.cache, auditDir: audits, get: f.get }));
  writeFileSync(path.join(f.cache, f.identity.key + '.bin.gz'), 'Authored corrupt cached archive'); await assert.rejects(trustRuntimeCache({ identity: f.identity, cache: f.cache, get: f.get, download: async () => { throw Error('No receipt for corrupt bytes'); } }));
});

test('CLI exports only finite identity/trust/result outputs and rejects an unvalidated private status', t => {
  const f = fixture(t), output = path.join(f.dir, 'github-output'), proof = path.join(f.dir, 'proof.json'); writeFileSync(output, '');
  const run = args => spawnSync(process.execPath, [helper, ...args], { env: { ...process.env, GITHUB_OUTPUT: output, GH_TOKEN: '', GITHUB_TOKEN: '' }, encoding: 'utf8', timeout: 10000 });
  const key = run(['key', '--identity', f.identityFile, '--target', 'linux-x64']); assert.equal(key.status, 0, key.stderr); assert(readFileSync(output, 'utf8').includes('key=' + f.identity.key)); assert(!key.stdout.includes('inputs')); assert(readFileSync(output, 'utf8').includes('generation=' + cacheGeneration()));
  const miss = run(['trust', '--identity', f.identityFile, '--cache', path.join(f.dir, 'absent'), '--output', proof]); assert.equal(miss.status, 0, miss.stderr); assert(readFileSync(output, 'utf8').includes('status=MISS'));
  const result = path.join(f.dir, 'private-result.json'); writeFileSync(result, json({ status: 'HIT', key: f.identity.key, target: f.identity.target, directory: '/authored/private/path' }));
  assert.equal(run(['result', '--file', result, '--expected-key', f.identity.key]).status, 0); assert(readFileSync(output, 'utf8').includes('hit=true')); assert(!readFileSync(output, 'utf8').includes('/authored/'));
  writeFileSync(result, json({ status: 'REJECTED', key: f.identity.key })); const rejected = run(['result', '--file', result, '--expected-key', f.identity.key]); assert.notEqual(rejected.status, 0); assert(!rejected.stderr.includes(f.dir));
});

test('cache transport generation uses UTC month/year boundaries without changing native identity', t => {
  const f = fixture(t), key = f.identity.key;
  assert.equal(cacheGeneration(new Date('2026-12-31T23:59:59.999Z')), '202612');
  assert.equal(cacheGeneration(new Date('2027-01-01T00:00:00.000Z')), '202701');
  assert.equal(cacheGeneration(new Date('2026-12-31T20:00:00-08:00')), '202701');
  assert.equal(cacheGeneration(new Date('2028-02-29T23:59:59.999Z')), '202802');
  assert.equal(cacheGeneration(new Date('2028-03-01T00:00:00Z')), '202803');
  assert.throws(() => cacheGeneration(new Date('invalid'))); assert.throws(() => cacheGeneration('202701'));
  assert.equal(validateIdentity(f.identity).key, key);
});
