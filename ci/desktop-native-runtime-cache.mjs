import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactMembers } from './selected-artifacts.mjs';
import { github } from './reader-verification-control.mjs';
import { scanReleasePrivacy, scannerVersion } from '../scripts/release-privacy.mjs';

const REPO = 'lwtlab/reader', WORKFLOW = '.github/workflows/desktop-candidates.yml';
const targets = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64'];
const HASH = /^[a-f0-9]{64}$/, SHA = /^[a-f0-9]{40}$/;
const root = path.resolve(import.meta.dirname, '..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const closed = (value, fields) => assert.deepEqual(Object.keys(value).sort(), [...fields].sort(), 'Unexpected native cache fields');
export function cacheGeneration(date = new Date()) {
  assert(date instanceof Date && Number.isFinite(date.getTime()), 'Valid cache generation date required');
  const year = date.getUTCFullYear(); assert(year >= 1000 && year <= 9999, 'Four-digit cache generation year required');
  return String(year) + String(date.getUTCMonth() + 1).padStart(2, '0');
}
const FAILURE_CODES = new Set(['ENV', 'IDENTITY', 'RUN', 'JOB', 'STEP', 'API', 'CONTRACT']);
class NativeCacheContractError extends Error {
  constructor(code) { super('Native runtime cache contract rejected'); assert(FAILURE_CODES.has(code)); this.failureCode = code; }
}
function guard(code, operation) {
  try { return operation(); } catch (error) { if (error instanceof NativeCacheContractError) throw error; throw new NativeCacheContractError(code); }
}
async function producerRead(get, endpoint) {
  try { return await get(endpoint); } catch (error) { if (error instanceof NativeCacheContractError) throw error; throw new NativeCacheContractError('API'); }
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const positive = value => { assert(Number.isSafeInteger(value) && value > 0); return value; };
const inputIdentity = identity => ({ inputs: identity.inputs, upstream: identity.upstream, platform: identity.compiler.platform, arch: identity.compiler.arch, backend: identity.backend });
const shortTarget = value => { const target = value.replace(/^desktop-/, ''); assert(targets.includes(target)); return target; };
const same = (a, b) => ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => a[key] === b[key]);
function regular(file) { const s = lstatSync(file); assert(s.isFile() && !s.isSymbolicLink() && s.nlink === 1, 'Independent regular native cache file required'); return s; }
function json(file) { const before = regular(file); assert(before.size > 0 && before.size <= 1024 * 1024); const bytes = readFileSync(file); assert(same(before, regular(file))); return { bytes, value: JSON.parse(bytes) }; }
async function fileHash(file) {
  const before = regular(file), fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { const start = await fd.stat(); assert(same(before, start)); const h = createHash('sha256'); for await (const chunk of fd.createReadStream({ autoClose: false })) h.update(chunk); assert(same(start, await fd.stat()) && same(start, regular(file))); return { bytes: start.size, sha256: h.digest('hex') }; }
  finally { await fd.close(); }
}
function directory(dir) { const s = lstatSync(dir); assert(s.isDirectory() && !s.isSymbolicLink()); }
function put(file, value) { writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); }
export function validateIdentity(value, target = value.target) {
  closed(value, ['schemaVersion', 'kind', 'target', 'backend', 'sourceSha', 'upstream', 'inputs', 'inputKey', 'inputIdentity', 'toolchain', 'key', 'compiler']);
  assert.equal(value.schemaVersion, 1); assert.equal(value.kind, 'reader-native-runtime-identity');
  assert.equal(value.target, 'desktop-' + shortTarget(target)); assert.match(value.sourceSha, SHA); assert.match(value.upstream, SHA);
  const [platform, arch] = shortTarget(value.target).split('-'); assert.equal(value.backend, platform === 'darwin' ? 'metal' : 'cpu');
  assert.equal(value.compiler.schemaVersion, 1); assert.equal(value.compiler.platform, platform); assert.equal(value.compiler.arch, arch); assert.equal(value.compiler.backend, value.backend);
  assert(value.inputs && Object.keys(value.inputs).length > 0 && Object.keys(value.inputs).length < 512);
  for (const [name, sha] of Object.entries(value.inputs)) { assert(name && !name.startsWith('/') && !name.split('/').includes('..')); assert.match(sha, HASH); }
  assert.deepEqual(value.inputIdentity, inputIdentity(value));
  assert.equal(value.inputKey, hash(canonical(value.inputIdentity)));
  assert.equal(value.toolchain, hash(canonical(value.compiler)));
  assert.equal(value.key, hash(JSON.stringify({ schemaVersion: 1, inputKey: value.inputKey, toolchain: value.toolchain })));
  return value;
}
function validateProof(proof, identity, archiveSha256) {
  closed(proof, ['schemaVersion', 'kind', 'repository', 'workflow', 'workflowSha', 'sourceSha', 'runId', 'attempt', 'ref', 'event', 'writerVerified', 'key', ...(archiveSha256 ? ['archiveSha256'] : [])]);
  assert.equal(proof.schemaVersion, 1); assert.equal(proof.kind, 'reader-native-runtime-cache-trust'); assert.equal(proof.repository, REPO); assert.equal(proof.workflow, WORKFLOW);
  assert.match(proof.workflowSha, SHA); assert.match(proof.sourceSha, SHA); positive(proof.runId); positive(proof.attempt);
  assert.equal(proof.ref, 'refs/heads/main'); assert.equal(proof.event, 'workflow_dispatch'); assert.equal(proof.writerVerified, true); assert.equal(proof.key, identity.key);
  if (archiveSha256) assert.equal(proof.archiveSha256, archiveSha256); return proof;
}
const PREPARE = 'Prepare complete locked core runtime';
export const RUNTIME_STEPS = [PREPARE, 'Export native runtime bytes', 'Audit exported native runtime bytes', 'Produce native runtime cache receipt', 'Upload native runtime cache receipt'];
async function pages(get, endpoint, key, max = 400) {
  const all = []; let total;
  for (let page = 1; page <= Math.ceil(max / 100); page++) {
    const value = await get(`repos/${REPO}/${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    assert(Number.isSafeInteger(value.total_count) && value.total_count >= 0 && value.total_count <= max);
    total ??= value.total_count; assert.equal(value.total_count, total); assert(Array.isArray(value[key]) && value[key].length <= 100); all.push(...value[key]);
    if (all.length >= total) { assert.equal(all.length, total); assert.equal(new Set(all.map(row => row.id)).size, all.length); return all; }
    assert.equal(value[key].length, 100);
  }
  throw Error('Incomplete native producer pagination');
}
export async function verifyProducer(proof, identity, get, phase = 'trusted', { pause = delay } = {}) {
  guard('IDENTITY', () => validateProof(proof, identity));
  const read = endpoint => producerRead(get, endpoint);
  const run = await read(`repos/${REPO}/actions/runs/${proof.runId}/attempts/${proof.attempt}`);
  guard('RUN', () => {
    assert.equal(run.id, proof.runId); assert.equal(run.run_attempt, proof.attempt); assert.equal(run.repository?.full_name, REPO); assert.equal(run.head_repository?.full_name, REPO);
    assert.equal(run.path, WORKFLOW); assert.equal(run.event, 'workflow_dispatch'); assert.equal(run.head_branch, 'main'); assert.equal(run.head_sha, proof.workflowSha);
    assert(['in_progress', 'completed'].includes(run.status), 'Producer execution has not started');
  });
  const required = phase === 'prepared' ? [PREPARE] : phase === 'audited' ? RUNTIME_STEPS.slice(0, 3) : RUNTIME_STEPS;
  let jobId;
  for (let observation = 0; observation < 4; observation++) {
    let jobs;
    try { jobs = await pages(read, `actions/runs/${proof.runId}/attempts/${proof.attempt}/jobs`, 'jobs'); }
    catch (error) { if (error instanceof NativeCacheContractError) throw error; throw new NativeCacheContractError('JOB'); }
    const job = guard('JOB', () => {
      const matches = jobs.filter(job => job.name === 'compile-' + shortTarget(identity.target)); assert.equal(matches.length, 1);
      const current = matches[0]; positive(current.id); jobId ??= current.id; assert.equal(current.id, jobId); assert.equal(current.run_id, proof.runId); assert.equal(current.run_attempt, proof.attempt); assert.equal(current.head_sha, proof.workflowSha); return current;
    });
    const pending = guard('STEP', () => {
      let number = 0, waiting = false;
      for (const name of required) {
        const steps = job.steps.filter(step => step.name === name); assert.equal(steps.length, 1); const step = steps[0]; positive(step.number); assert(step.number > number); number = step.number;
        if (step.status === 'completed') assert.equal(step.conclusion, 'success');
        else { assert(['pending', 'queued', 'in_progress'].includes(step.status)); assert.equal(step.conclusion, null); waiting = true; }
      }
      return waiting;
    });
    // The prior step's completion can become visible after its successor starts.
    // Each read still requires exact job identity and eventual successful scope.
    if (!pending) return { run, job };
    if (observation === 3) throw new NativeCacheContractError('STEP');
    await pause(1000 * (observation + 1));
  }
}
export async function producerProof(identity, target, env, get, options) {
  guard('IDENTITY', () => validateIdentity(identity, target));
  const proof = guard('ENV', () => {
    assert.equal(env.GITHUB_REPOSITORY, REPO); assert.equal(env.GITHUB_REF, 'refs/heads/main'); assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch'); assert.equal(env.SOURCE_REF, identity.sourceSha);
    assert.match(env.GITHUB_SHA ?? '', SHA); positive(Number(env.GITHUB_RUN_ID)); positive(Number(env.GITHUB_RUN_ATTEMPT));
    return { schemaVersion: 1, kind: 'reader-native-runtime-cache-trust', repository: REPO, workflow: WORKFLOW,
      workflowSha: env.GITHUB_SHA, sourceSha: identity.sourceSha, runId: Number(env.GITHUB_RUN_ID), attempt: Number(env.GITHUB_RUN_ATTEMPT), ref: env.GITHUB_REF, event: env.GITHUB_EVENT_NAME, writerVerified: true, key: identity.key };
  });
  await verifyProducer(proof, identity, get, 'prepared', options); return proof;
}
export async function readCache(identity, cache) {
  validateIdentity(identity); directory(cache);
  assert.deepEqual(readdirSync(cache).sort(), [identity.key + '.bin.gz', identity.key + '.json', 'native-runtime-cache.json'].sort());
  const manifest = json(path.join(cache, 'native-runtime-cache.json')), record = json(path.join(cache, identity.key + '.json'));
  closed(manifest.value, ['schemaVersion', 'kind', 'identity', 'archive', 'producer']); assert.equal(manifest.value.schemaVersion, 1); assert.equal(manifest.value.kind, 'reader-native-runtime-cache');
  const oldIdentity = validateIdentity(manifest.value.identity); assert.equal(oldIdentity.key, identity.key); assert.equal(oldIdentity.target, identity.target); assert.equal(oldIdentity.backend, identity.backend);
  const archive = record.value; closed(archive, ['schemaVersion', 'kind', 'status', 'target', 'inputKey', 'inputIdentity', 'toolchain', 'key', 'sourceSha', 'bytes', 'sha256']);
  assert.equal(archive.schemaVersion, 1); assert.equal(archive.kind, 'reader-engine-cache'); assert.equal(archive.status, 'HIT');
  for (const field of ['target', 'inputKey', 'toolchain', 'key']) assert.equal(archive[field], identity[field]);
  assert.deepEqual(archive.inputIdentity, inputIdentity(identity)); assert.equal(archive.inputKey, hash(canonical(archive.inputIdentity)));
  assert.equal(archive.sourceSha, oldIdentity.sourceSha); assert.deepEqual(archive, manifest.value.archive);
  const producer = validateProof(manifest.value.producer, oldIdentity); assert.equal(producer.sourceSha, oldIdentity.sourceSha);
  assert(Number.isSafeInteger(archive.bytes) && archive.bytes > 0 && archive.bytes < 2 ** 31); assert.match(archive.sha256, HASH);
  assert.deepEqual(await fileHash(path.join(cache, identity.key + '.bin.gz')), { bytes: archive.bytes, sha256: archive.sha256 });
  return { manifest, record, archive, producer };
}
function currentPolicy() {
  const h = createHash('sha256'); for (const name of ['scripts/release-privacy.mjs', 'scripts/release/privacy-gitleaks.toml', 'scripts/release/privacy-public-data.json', 'scripts/release/hermes-strings.mjs']) h.update(readFileSync(path.join(root, name))); return h.digest('hex');
}
async function decodedHash(dir) {
  directory(dir); const entries = [], files = [];
  async function walk(relative) {
    const file = path.join(dir, relative), stat = lstatSync(file); assert(!stat.isSymbolicLink());
    if (stat.isDirectory()) { entries.push([relative, 'dir']); for (const name of readdirSync(file).sort()) await walk(path.join(relative, name)); }
    else { regular(file); assert(!/\.(zip|apk|aab|ipa|asar|dmg|deb|appimage|7z|tgz|gz|bz2|xz|tar|rar)$/i.test(file), 'Native decoded scope cannot hide nested containers'); assert(files.length < 10000); entries.push([relative, 'file', stat.size]); const info = await fileHash(file); files.push([relative.split(path.sep).join('/'), info.sha256, info.bytes]); }
  }
  await walk(''); assert(files.length); return { sha256: hash(JSON.stringify({ entries, files })), files: files.length };
}
export async function auditRuntimeCache({ cache, decoded, output, projectDir, scan = scanReleasePrivacy }) {
  assert(!existsSync(output)); const identity = validateIdentity(json(path.join(cache, 'native-runtime-cache.json')).value.identity); await readCache(identity, cache);
  assert.equal(path.resolve(decoded), path.resolve(cache + '.native')); await decodedHash(decoded); mkdirSync(output, { mode: 0o700 });
  for (const [scope, file] of [['archive', path.join(cache, identity.key + '.bin.gz')], ['record', path.join(cache, identity.key + '.json')], ['manifest', path.join(cache, 'native-runtime-cache.json')], ['decoded', decoded]]) {
    const report = await scan(file, { profile: 'desktop', plainFile: true, projectDir }); put(path.join(output, scope + '.json'), report); assert.equal(report.status, 'PASS', 'Native cache privacy did not pass');
  }
}
function reportPass(report, expected, policy) {
  assert.equal(report.kind, 'release-privacy-audit'); assert.equal(report.schemaVersion, 1); assert.equal(report.status, 'PASS'); assert.equal(report.profile, 'desktop'); assert.equal(report.hashKind, expected.hashKind); assert.equal(report.artifactSha256, expected.sha256);
  assert.equal(report.scanner?.gitleaks, scannerVersion); assert.equal(report.scanner.policySha256, policy); assert(Number.isSafeInteger(report.filesScanned) && report.filesScanned > 0); assert(Array.isArray(report.findings) && report.findings.length === 0);
}
export async function createReceipt({ identity, cache, auditDir, get }) {
  const bundle = await readCache(identity, cache); await verifyProducer(bundle.producer, identity, get, 'audited');
  const decoded = cache + '.native', tree = await decodedHash(decoded), native = json(path.join(decoded, 'native-runtime.json'));
  closed(native.value, ['schemaVersion', 'kind', 'key', 'inputKey', 'inputIdentity', 'toolchain', 'sourceSha', 'target', 'backend', 'files']);
  assert.equal(native.value.schemaVersion, 1); assert.equal(native.value.kind, 'reader-native-runtime-kit');
  for (const field of ['key', 'inputKey', 'toolchain', 'target', 'backend']) assert.equal(native.value[field], identity[field]);
  assert.deepEqual(native.value.inputIdentity, identity.inputIdentity); assert.equal(native.value.sourceSha, bundle.producer.sourceSha); assert(Array.isArray(native.value.files) && native.value.files.length > 0);
  const policy = currentPolicy(), scopes = [
    { scope: 'archive', hashKind: 'file-sha256', sha256: bundle.archive.sha256 },
    { scope: 'record', hashKind: 'file-sha256', sha256: hash(bundle.record.bytes) },
    { scope: 'manifest', hashKind: 'file-sha256', sha256: hash(bundle.manifest.bytes) },
    { scope: 'decoded', hashKind: 'sorted-tree-sha256-v2', sha256: tree.sha256 },
  ];
  directory(auditDir); assert.deepEqual(readdirSync(auditDir).sort(), scopes.map(row => row.scope + '.json').sort());
  const reports = scopes.map(expected => { const original = json(path.join(auditDir, expected.scope + '.json')); reportPass(original.value, expected, policy); if (expected.scope === 'decoded') assert.equal(original.value.filesScanned, tree.files); return { ...expected, reportSha256: hash(original.bytes), filesScanned: original.value.filesScanned }; });
  return { schemaVersion: 1, kind: 'reader-native-runtime-cache-receipt', key: identity.key, inputKey: identity.inputKey, inputIdentity: inputIdentity(identity), toolchain: identity.toolchain, target: identity.target, backend: identity.backend,
    archiveSha256: bundle.archive.sha256, archiveBytes: bundle.archive.bytes, recordSha256: hash(bundle.record.bytes), manifestSha256: hash(bundle.manifest.bytes), nativeManifestSha256: hash(native.bytes), producer: bundle.producer,
    privacy: { policySha256: policy, gitleaks: scannerVersion, reports, filesScanned: reports.reduce((n, row) => n + row.filesScanned, 0) } };
}
export async function writeAuditedReceipt({ receipt, output, projectDir, scan = scanReleasePrivacy }) {
  assert(!existsSync(output)); mkdirSync(output, { mode: 0o700 });
  const file = path.join(output, 'native-runtime-receipt.json'); put(file, receipt);
  const before = await fileHash(file); assert(before.bytes <= 65536, 'Native runtime receipt exceeds its bounded artifact contract');
  const report = await scan(file, { profile: 'desktop', plainFile: true, projectDir });
  put(output + '.privacy.json', report);
  reportPass(report, { hashKind: 'file-sha256', sha256: before.sha256 }, currentPolicy());
  assert.deepEqual(await fileHash(file), before, 'Receipt changed after its final privacy scan');
}
function validateReceipt(receipt, identity, bundle) {
  closed(receipt, ['schemaVersion', 'kind', 'key', 'inputKey', 'inputIdentity', 'toolchain', 'target', 'backend', 'archiveSha256', 'archiveBytes', 'recordSha256', 'manifestSha256', 'nativeManifestSha256', 'producer', 'privacy']);
  assert.equal(receipt.schemaVersion, 1); assert.equal(receipt.kind, 'reader-native-runtime-cache-receipt');
  for (const key of ['key', 'inputKey', 'toolchain', 'target', 'backend']) assert.equal(receipt[key], identity[key]);
  assert.deepEqual(receipt.inputIdentity, inputIdentity(identity));
  assert.equal(receipt.archiveSha256, bundle.archive.sha256); assert.equal(receipt.archiveBytes, bundle.archive.bytes); assert.equal(receipt.recordSha256, hash(bundle.record.bytes)); assert.equal(receipt.manifestSha256, hash(bundle.manifest.bytes)); assert.match(receipt.nativeManifestSha256, HASH); assert.deepEqual(receipt.producer, bundle.producer);
  closed(receipt.privacy, ['policySha256', 'gitleaks', 'reports', 'filesScanned']); assert.equal(receipt.privacy.policySha256, currentPolicy()); assert.equal(receipt.privacy.gitleaks, scannerVersion);
  const rows = receipt.privacy.reports; assert(Array.isArray(rows)); assert.deepEqual(rows.map(row => row.scope), ['archive', 'record', 'manifest', 'decoded']);
  for (const [i, row] of rows.entries()) { closed(row, ['scope', 'hashKind', 'sha256', 'reportSha256', 'filesScanned']); assert.match(row.sha256, HASH); assert.match(row.reportSha256, HASH); assert.equal(row.hashKind, i === 3 ? 'sorted-tree-sha256-v2' : 'file-sha256'); positive(row.filesScanned); }
  assert.equal(rows[0].sha256, receipt.archiveSha256); assert.equal(rows[1].sha256, receipt.recordSha256); assert.equal(rows[2].sha256, receipt.manifestSha256); assert.equal(receipt.privacy.filesScanned, rows.reduce((n, r) => n + r.filesScanned, 0));
  return receipt;
}
export async function trustRuntimeCache({ identity, cache, get, download }) {
  validateIdentity(identity); if (!existsSync(cache)) return { status: 'MISS' };
  const bundle = await readCache(identity, cache); await verifyProducer(bundle.producer, identity, get);
  const producer = bundle.producer, name = `reader-native-runtime-receipt-${shortTarget(identity.target)}-${producer.runId}-${producer.attempt}`;
  const artifacts = await pages(get, `actions/runs/${producer.runId}/artifacts`, 'artifacts'); const matches = artifacts.filter(a => a.name === name && !a.expired); assert.equal(matches.length, 1);
  const artifact = matches[0]; positive(artifact.id); assert.equal(artifact.workflow_run?.id, producer.runId); assert.equal(artifact.workflow_run.head_sha, producer.workflowSha); assert.match(artifact.digest, /^sha256:[a-f0-9]{64}$/); assert(artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 512 * 1024);
  const bytes = await download(artifact); assert(Buffer.isBuffer(bytes)); assert.equal(bytes.length, artifact.size_in_bytes); assert.equal('sha256:' + hash(bytes), artifact.digest);
  const members = artifactMembers(bytes, ['native-runtime-receipt.json']); const receipt = JSON.parse(members['native-runtime-receipt.json']); validateReceipt(receipt, identity, bundle);
  return { status: 'TRUSTED', proof: { ...producer, archiveSha256: bundle.archive.sha256 } };
}
async function artifactDownload(artifact, token) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`https://api.github.com/repos/${REPO}/actions/artifacts/${artifact.id}/zip?read_nonce=${randomUUID()}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Cache-Control': 'no-cache' }, redirect: 'manual', signal: AbortSignal.timeout(60000) });
      assert.equal(response.status, 302); const location = new URL(response.headers.get('location')); assert.equal(location.protocol, 'https:'); assert(!location.username && !location.password);
      const downloaded = await fetch(location, { redirect: 'error', signal: AbortSignal.timeout(60000) }); assert(downloaded.ok && downloaded.body); const parts = []; let size = 0;
      for await (const part of downloaded.body) { size += part.length; assert(size <= 512 * 1024); parts.push(part); } return Buffer.concat(parts);
    } catch { if (attempt === 2) throw Error('Bounded native receipt read failed'); }
  }
}
function output(values) { if (process.env.GITHUB_OUTPUT) for (const [key, value] of Object.entries(values)) { assert(/^[a-z_]+$/.test(key)); assert(key === 'generation' ? /^[1-9][0-9]{3}(?:0[1-9]|1[0-2])$/.test(String(value)) : /^(?:[a-f0-9]{64}|true|false|TRUSTED|MISS|desktop-(?:darwin-(?:arm64|x64)|linux-x64|win32-x64)|metal|cpu)$/.test(String(value))); appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`); } }
async function main() {
  const [command, ...args] = process.argv.slice(2), options = {}; assert(args.length % 2 === 0);
  for (let i = 0; i < args.length; i += 2) { assert(['--identity', '--target', '--cache', '--output', '--audit-dir', '--decoded', '--project-dir', '--file', '--expected-key'].includes(args[i]) && !options[args[i]]); options[args[i]] = args[i + 1]; }
  const identity = options['--identity'] ? guard('IDENTITY', () => validateIdentity(json(options['--identity']).value, options['--target'] ?? undefined)) : undefined;
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  const get = endpoint => { guard('ENV', () => assert(token)); return github(token)(endpoint + (endpoint.includes('?') ? '&' : '?') + 'read_nonce=' + randomUUID()); };
  if (command === 'key') { assert(identity); output({ key: identity.key, supported: true, generation: cacheGeneration(), target: identity.target, backend: identity.backend }); }
  else if (command === 'producer') put(options['--output'], await producerProof(identity, options['--target'], process.env, get));
  else if (command === 'trust') { const result = await trustRuntimeCache({ identity, cache: options['--cache'], get, download: artifact => artifactDownload(artifact, token) }); if (result.proof) put(options['--output'], result.proof); output({ status: result.status }); }
  else if (command === 'audit') { await auditRuntimeCache({ cache: options['--cache'], decoded: options['--decoded'], output: options['--output'], projectDir: options['--project-dir'] }); }
  else if (command === 'receipt') { const receipt = await createReceipt({ identity, cache: options['--cache'], auditDir: options['--audit-dir'], get }); await writeAuditedReceipt({ receipt, output: options['--output'], projectDir: options['--project-dir'] }); }
  else if (command === 'result') { const value = json(options['--file']).value; assert(['HIT', 'MISS'].includes(value.status)); assert.match(options['--expected-key'], HASH); assert.equal(value.key, options['--expected-key']); output({ hit: value.status === 'HIT' }); }
  else throw Error('Unknown native runtime bridge command');
  console.log(JSON.stringify({ status: 'PASS', command }));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(JSON.stringify({ status: 'REJECTED', failureCode: error instanceof NativeCacheContractError ? error.failureCode : 'CONTRACT', reason: 'Native runtime cache provenance or audit contract failed' })); process.exitCode = 1; });
