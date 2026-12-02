import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { downloadCandidateArchive, extractCandidateArchive } from './candidate-archive.mjs';
import { validateRetentionReceipt, retainCandidate, verifyRestoredCandidate } from './retain-candidate.mjs';
import { verifyCheckpointExecution, collectCheckpointExecution } from './requalification-contract.mjs';
import { verifyBaseline, verifyCandidateOnline } from './verify-portable-baseline.mjs';
import { verifyQaSource, recordQaSource } from './verify-qa-source.mjs';
import { recheckPlan } from './recheck-candidate.mjs';
import { auditCandidates } from './privacy-candidates.mjs';
import { scanReleasePrivacy } from '../scripts/release-privacy.mjs';

const REPO = 'lwtlab/reader';
const SHA = /^[a-f0-9]{40}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const targets = JSON.parse(readFileSync(new URL('./targets.json', import.meta.url)));
const imports = JSON.parse(readFileSync(new URL('./checkpoint-import-baselines.json', import.meta.url)));
const ordinaryJson = filename => {
  const bytes = readFileSync(filename); assert.ok(bytes.length <= 1024 * 1024, 'Metadata bound exceeded'); return JSON.parse(bytes);
};
const save = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
const positive = n => Number.isSafeInteger(n) && n > 0;

// Bind actual executable QA, including host wrappers and source-selection guards.
export const CLOUD_QA_CONTRACT = hash(JSON.stringify([
  './recheck-candidate.mjs', './verify-qa-source.mjs', './run-xvfb.sh', './run-window-qa-linux.sh',
  './candidate-archive.mjs', './cloud-checkpoint.mjs', './requalification-contract.mjs', './privacy-candidates.mjs',
  './source-process-env.mjs', './private-step.mjs',
].map(file => ({ file, sha256: hash(readFileSync(new URL(file, import.meta.url))) }))));

export async function githubJson(endpoint) {
  assert.ok(/^[A-Za-z0-9_./?=&-]+$/.test(endpoint), 'Unsafe metadata endpoint');
  for (let retry = 0; retry < 3; retry++) {
    try {
      const response = await fetch(`https://api.github.com/repos/${REPO}/${endpoint}${endpoint.includes('?') ? '&' : '?'}read_nonce=${Date.now()}-${retry}`, {
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
          ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
        signal: AbortSignal.timeout(40_000), redirect: 'error',
      });
      assert.ok(response.ok, 'Actions metadata unavailable');
      let count = 0; const chunks = [];
      for await (const chunk of response.body) { count += chunk.length; assert.ok(count <= 8 * 1024 * 1024); chunks.push(chunk); }
      return JSON.parse(Buffer.concat(chunks));
    } catch { if (retry === 2) throw new Error('Unable to read bounded public metadata'); }
  }
}
async function collection(endpoint, key, get = githubJson) {
  const items = []; let total;
  for (let page = 1; page <= 5; page++) {
    const data = await get(`${endpoint}?per_page=100&page=${page}`);
    assert.ok(Number.isSafeInteger(data.total_count) && data.total_count >= 0 && data.total_count <= 500);
    total ??= data.total_count; assert.equal(data.total_count, total);
    assert.ok(Array.isArray(data[key])); items.push(...data[key]);
    if (items.length === total) return items;
    assert.equal(data[key].length, 100, 'Incomplete Actions collection');
  }
  throw new Error('Actions collection incomplete');
}
function producer(run) {
  assert.ok(positive(run?.id) && positive(run.run_attempt) && SHA.test(run.head_sha));
  assert.equal(run.repository?.full_name, REPO); assert.equal(run.head_repository?.full_name, REPO);
  assert.equal(run.event, 'workflow_dispatch'); assert.equal(run.head_branch, 'main'); assert.equal(run.status, 'completed');
  const kind = { '.github/workflows/desktop-candidates.yml': 'compiled', '.github/workflows/desktop-checkpoint-import.yml': 'imported-qualified' }[run.path];
  assert.ok(kind, 'Unsupported checkpoint producer'); return kind;
}
export function checkpointArtifact(target, run, jobs, artifacts) {
  const kind = producer(run);
  const name = `reader-${target}-unqualified-checkpoint-${run.run_attempt}`;
  const selected = artifacts.filter(a => a.name === name);
  assert.equal(selected.length, 1, 'Missing or ambiguous checkpoint artifact');
  const artifact = selected[0];
  assert.equal(artifact.expired, false); assert.equal(artifact.workflow_run?.id, run.id);
  assert.equal(artifact.workflow_run?.head_sha, run.head_sha);
  assert.ok(Date.parse(artifact.expires_at) > Date.now(), 'Checkpoint expired');
  assert.match(artifact.digest ?? '', /^sha256:[a-f0-9]{64}$/);
  const checkpoint = { kind, run_id: run.id, attempt: run.run_attempt, artifact_id: artifact.id,
    artifact_name: name, archive_digest: artifact.digest, workflow_ref: run.head_sha,
    source_ref: '0'.repeat(40), receipt_sha256: '0'.repeat(64) };
  verifyCheckpointExecution(target, run, jobs, checkpoint);
  return { artifact, checkpoint };
}
async function publicFile(filename, revision, get = githubJson) {
  assert.match(revision, SHA);
  const result = await get(`contents/ci/${filename}?ref=${revision}`);
  assert.equal(result.encoding, 'base64'); assert.ok(result.size <= 256 * 1024);
  const bytes = Buffer.from(result.content, 'base64'); assert.equal(bytes.length, result.size);
  return JSON.parse(bytes);
}
export async function selectCheckpoints(runId, attempt, requested = 'all', get = githubJson) {
  assert.ok(positive(runId) && (attempt === undefined || positive(attempt)));
  const run = await get(`actions/runs/${runId}${attempt ? `/attempts/${attempt}` : ''}`);
  assert.equal(run.id, runId); if (attempt !== undefined) assert.equal(run.run_attempt, attempt);
  const kind = producer(run);
  const jobs = await collection(`actions/runs/${runId}/attempts/${run.run_attempt}/jobs`, 'jobs', get);
  const prefix = kind === 'compiled' ? 'compile-' : 'import-';
  assert.ok(requested === 'all' || targets.some(t => t.id === requested));
  // The trusted workflow binds this exact title to runtime_only before any build step.
  // Failed/cancelled experiments also have no app checkpoint; a success marker cannot identify them.
  const runtimeOnly = kind === 'compiled' && /^Desktop (all|darwin-arm64|darwin-x64|linux-x64|win32-x64) native runtime$/.exec(run.display_title ?? '');
  if (runtimeOnly) {
    assert.ok(runtimeOnly[1] === 'all' || jobs.filter(job => job.name.startsWith(prefix)).every(job => job.name === prefix + runtimeOnly[1]), 'Runtime-only target disagrees with compile jobs');
    assert.equal(requested, 'all', 'No selected checkpoint platform');
    return [];
  }
  const matrix = targets.filter(t => (requested === 'all' ? jobs.some(j => j.name === `${prefix}${t.id}`) : t.id === requested))
    .map(t => ({ ...t, checkpoint_run: runId, checkpoint_attempt: run.run_attempt }));
  // Contracts-only runs have no compile/import jobs and deliberately dispatch no QA.
  assert.ok(matrix.length || requested === 'all', 'No selected checkpoint platform');
  return matrix;
}

export async function prepareCheckpoint({ runId, attempt, target, output, qaRef = '', get = githubJson, download = downloadCandidateArchive, verifyUpgradeBaseline = verifyCandidateOnline } = {}) {
  assert.ok(positive(runId) && positive(attempt));
  assert.ok(targets.some(t => t.id === target)); assert.ok(!qaRef || SHA.test(qaRef));
  const run = await get(`actions/runs/${runId}/attempts/${attempt}`);
  assert.equal(run.id, runId); assert.equal(run.run_attempt, attempt);
  const jobs = await collection(`actions/runs/${runId}/attempts/${attempt}/jobs`, 'jobs', get);
  const artifacts = await collection(`actions/runs/${runId}/artifacts`, 'artifacts', get);
  const { artifact, checkpoint } = checkpointArtifact(target, run, jobs, artifacts);
  mkdirSync(output, { mode: 0o700 });
  const zip = path.join(output, 'checkpoint.zip'); await download(artifact, zip);
  const encrypted = path.join(output, 'encrypted'); extractCandidateArchive(zip, encrypted, 'encrypted');
  const receiptBytes = readFileSync(path.join(encrypted, 'retention.json'));
  assert.ok(receiptBytes.length <= 256 * 1024);
  const receipt = validateRetentionReceipt(JSON.parse(receiptBytes), { requireCloud: true });
  const binding = receipt.binding;
  assert.equal(binding.run, run.id); assert.equal(binding.attempt, run.run_attempt);
  assert.equal(binding.workflowSha, run.head_sha); assert.equal(binding.target, target);
  checkpoint.source_ref = binding.sourceRef; checkpoint.receipt_sha256 = hash(receiptBytes);
  verifyCheckpointExecution(target, run, jobs, checkpoint);
  let importedFrom = null;
  if (checkpoint.kind === 'imported-qualified') {
    const frozen = await publicFile('checkpoint-import-baselines.json', run.head_sha, get);
    const original = frozen[target]; assert.ok(original && original.source_ref === binding.sourceRef);
    assert.equal(original.recheck_qa_source_ref || original.qa_source_ref || original.source_ref, binding.qaSourceRef);
    for (const [field, input] of [['verify_upgrade', 'verifyUpgrade'], ['enable_updates', 'enableUpdates'], ['include_runtime', 'includeRuntime']]) assert.equal(original[field], binding[input]);
    importedFrom = original;
  }
  const baselineConfig = await publicFile('upgrade-baselines.json', run.head_sha, get);
  assert.ok(baselineConfig[target]);
  if (binding.verifyUpgrade) {
    await verifyUpgradeBaseline(target, baselineConfig);
    const baselineArtifact = await get(`actions/artifacts/${baselineConfig[target].artifact_id}`);
    assert.equal(baselineArtifact.digest, baselineConfig[target].archive_digest);
    await download(baselineArtifact, path.join(output, 'baseline.zip'));
    extractCandidateArchive(path.join(output, 'baseline.zip'), path.join(output, 'baseline'), 'qualified');
  }
  const state = { schemaVersion: 1, kind: 'reader-cloud-checkpoint-input', checkpoint,
    binding, qaSourceRef: qaRef || binding.qaSourceRef, importedFrom, upgradeBaseline: binding.verifyUpgrade ? baselineConfig[target] : null };
  save(path.join(output, 'state.json'), state);
  save(path.join(output, 'expected.json'), { binding, receiptSha256: checkpoint.receipt_sha256 });
  save(path.join(output, 'upgrade-baselines.json'), baselineConfig);
  return state;
}

export async function importQualified(target, output, { get = githubJson, download = downloadCandidateArchive, approved = imports[target] } = {}) {
  assert.ok(approved);
  const approvedRun = `actions/runs/${approved.run_id}${approved.producer_kind ? `/attempts/${approved.attempt}` : ''}`;
  const [run, artifact, jobs] = await Promise.all([
    get(approvedRun), get(`actions/artifacts/${approved.artifact_id}`),
    collection(`${approvedRun}/jobs`, 'jobs', get),
  ]);
  const origin = approved.producer_kind === 'desktop-recheck-v1'
    ? await collectCheckpointExecution(approved.requalification.checkpoint, get) : undefined;
  const candidateApproval = { ...approved };
  for (const key of ['include_runtime', 'enable_updates', 'verify_upgrade', 'recheck_qa_source_ref']) delete candidateApproval[key];
  verifyBaseline(target, run, artifact, jobs, { [target]: candidateApproval }, origin);
  const job = jobs.find(j => j.name === target);
  if (!approved.producer_kind) {
    const name = target === 'linux-x64' ? 'Verify actual Linux installer version upgrade' : 'Verify actual installer version upgrade';
    const steps = job.steps.filter(step => step.name === name);
    assert.equal(steps.length, 1, 'Historical target upgrade step is missing or ambiguous');
    assert.equal(steps[0].conclusion, approved.verify_upgrade ? 'success' : 'skipped');
  }
  mkdirSync(output, { mode: 0o700 });
  await download(artifact, path.join(output, 'original.zip'));
  extractCandidateArchive(path.join(output, 'original.zip'), path.join(output, 'candidate'), 'qualified');
  if (approved.producer_kind === 'desktop-recheck-v1') {
    const bytes = readFileSync(path.join(output, 'candidate', 'desktop-requalification.json'));
    assert.equal(hash(bytes), approved.requalification.qualification_sha256);
    const record = JSON.parse(bytes);
    assert.equal(record.status, 'PASS'); assert.equal(record.verifyUpgrade, approved.verify_upgrade);
    assert.equal(record.target, target); assert.equal(record.sourceRef, approved.source_ref);
    assert.equal(record.run, approved.run_id); assert.equal(record.attempt, approved.attempt);
  }
  save(path.join(output, 'origin.json'), approved);
  return approved;
}

async function fileDigest(file) { const digest = createHash('sha256'); for await (const chunk of createReadStream(file)) digest.update(chunk); return digest.digest('hex'); }

/** Re-read the original immutable authority after native processes have exited. */
export async function revalidateQualificationInput({ state, expected, runId, attempt, target, archive, qaRef = '', get = githubJson }) {
  assert.ok(positive(runId) && positive(attempt));
  const run = await get(`actions/runs/${runId}/attempts/${attempt}`);
  assert.equal(run.id, runId); assert.equal(run.run_attempt, attempt);
  const jobs = await collection(`actions/runs/${runId}/attempts/${attempt}/jobs`, 'jobs', get);
  const artifacts = await collection(`actions/runs/${runId}/artifacts`, 'artifacts', get);
  const { artifact, checkpoint } = checkpointArtifact(target, run, jobs, artifacts);
  const bytes = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', `
import hashlib,os,stat,sys,zipfile
before=os.lstat(sys.argv[1]);assert stat.S_ISREG(before.st_mode)
fd=os.open(sys.argv[1],os.O_RDONLY|getattr(os,'O_NOFOLLOW',0))
with os.fdopen(fd,'rb') as raw:
 # Windows path stat and descriptor stat can expose different timestamp precision.
 # Compare identity across open, then metadata using the same descriptor API.
 opened=os.fstat(raw.fileno());assert stat.S_ISREG(opened.st_mode)
 assert (opened.st_dev,opened.st_ino)==(before.st_dev,before.st_ino)
 def digest():
  raw.seek(0);h=hashlib.sha256()
  while True:
   chunk=raw.read(1024*1024)
   if not chunk:return 'sha256:'+h.hexdigest()
   h.update(chunk)
 assert digest()==sys.argv[2];raw.seek(0)
 with zipfile.ZipFile(raw) as archive:
  entries=[e for e in archive.infolist() if e.filename=='retention.json']
  assert len(entries)==1 and 0<entries[0].file_size<=256*1024
  result=archive.read(entries[0])
 assert digest()==sys.argv[2]
 after=os.fstat(raw.fileno())
 assert (opened.st_dev,opened.st_ino,opened.st_size,opened.st_mtime_ns,opened.st_ctime_ns)==(after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns)
 sys.stdout.buffer.write(result)
`, archive, artifact.digest], { timeout: 180_000, maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const receipt = validateRetentionReceipt(JSON.parse(bytes), { requireCloud: true });
  assert.equal(receipt.binding.run, runId); assert.equal(receipt.binding.attempt, attempt);
  assert.equal(receipt.binding.workflowSha, run.head_sha); assert.equal(receipt.binding.target, target);
  checkpoint.source_ref = receipt.binding.sourceRef; checkpoint.receipt_sha256 = hash(bytes);
  assert.deepEqual(state.checkpoint, checkpoint); assert.deepEqual(state.binding, receipt.binding);
  assert.deepEqual(expected, { binding: receipt.binding, receiptSha256: hash(bytes) });
  assert.equal(state.qaSourceRef, qaRef || receipt.binding.qaSourceRef);
  const frozen = await publicFile('upgrade-baselines.json', run.head_sha, get);
  assert.deepEqual(state.upgradeBaseline, receipt.binding.verifyUpgrade ? frozen[target] : null);
  if (checkpoint.kind === 'imported-qualified') {
    const imported = await publicFile('checkpoint-import-baselines.json', run.head_sha, get);
    assert.deepEqual(state.importedFrom, imported[target]);
  } else assert.equal(state.importedFrom, null);
  return state;
}
export async function qualifyCandidate({ source, state, qaResult, expected, candidate, env = process.env,
  audit = auditCandidates, scan = scanReleasePrivacy } = {}) {
  assert.equal(env.GITHUB_REPOSITORY, REPO); assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.match(env.GITHUB_WORKFLOW_REF ?? '', /^lwtlab\/reader\/.github\/workflows\/desktop-recheck[.]yml@refs\/heads\/main$/);
  assert.ok(SHA.test(env.GITHUB_SHA) && positive(Number(env.GITHUB_RUN_ID)) && positive(Number(env.GITHUB_RUN_ATTEMPT)));
  assert.equal(state.kind, 'reader-cloud-checkpoint-input'); assert.deepEqual(state.binding, expected.binding);
  assert.equal(state.checkpoint.receipt_sha256, expected.receiptSha256);
  assert.equal(state.checkpoint.source_ref, state.binding.sourceRef);
  assert.equal(qaResult.schemaVersion, 1); assert.equal(qaResult.kind, 'reader-local-candidate-recheck');
  assert.equal(qaResult.retentionSha256, expected.receiptSha256);
  assert.deepEqual(qaResult.execution, { repository: REPO, workflowSha: env.GITHUB_SHA,
    run: Number(env.GITHUB_RUN_ID), attempt: Number(env.GITHUB_RUN_ATTEMPT) });
  assert.equal(qaResult.status, 'PASS'); assert.equal(qaResult.qualification, 'UNQUALIFIED');
  assert.equal(qaResult.phase, 'PRE_PRIVACY_COMPLETE'); assert.deepEqual(qaResult.binding, state.binding);
  assert.equal(qaResult.qaSourceRef, state.qaSourceRef);
  assert.equal(qaResult.verifyUpgrade, state.binding.verifyUpgrade);
  const options = { source, sourceRef: state.binding.sourceRef,
    ...(state.qaSourceRef !== state.binding.sourceRef ? { qaSource: path.resolve(source, '..', 'qa-source'), qaRef: state.qaSourceRef } : {}) };
  const verified = verifyQaSource(options);
  const stages = ['materialize', ...recheckPlan(state.binding.target, { ...options,
    verifyUpgrade: state.binding.verifyUpgrade, baseline: path.resolve('baseline') }).filter(t => t.id !== 'privacy').map(t => t.id)];
  assert.deepEqual(qaResult.tasks.map(t => t.id), stages);
  assert.ok(qaResult.tasks.every(t => t.status === 'PASS' && Number.isFinite(t.durationMs) && t.durationMs >= 0));
  await verifyRestoredCandidate(candidate, expected);
  const original = ordinaryJson(path.join(candidate, 'UNQUALIFIED.json')).files;
  const qaFile = path.join(candidate, 'desktop-qa-source.json');
  if (!existsSync(qaFile)) recordQaSource(options, qaFile);
  const filename = path.join(candidate, 'desktop-requalification.json');
  const record = { schemaVersion: 1, kind: 'reader-desktop-cloud-requalification', status: 'PENDING_PRIVACY',
    run: Number(env.GITHUB_RUN_ID), attempt: Number(env.GITHUB_RUN_ATTEMPT), workflowSha: env.GITHUB_SHA,
    target: state.binding.target, sourceRef: state.binding.sourceRef, qaSourceRef: state.qaSourceRef,
    changedQaPaths: verified.changedPaths, contractSha256: CLOUD_QA_CONTRACT, checkpoint: state.checkpoint,
    importedFrom: state.importedFrom, verifyUpgrade: state.binding.verifyUpgrade, upgradeBaseline: state.upgradeBaseline,
    artifactManifestSha256: await fileDigest(path.join(candidate, 'desktop-artifacts.json')),
    tasks: qaResult.tasks, privacyPolicySha256: null };
  save(filename, record);
  try {
    const privacyStarted = Date.now();
    const reports = await audit(candidate);
    const policies = new Set(reports.map(r => r.scanner.policySha256)); assert.equal(policies.size, 1);
    const policy = [...policies][0]; assert.match(policy, /^[a-f0-9]{64}$/);
    for (const file of original) assert.equal(await fileDigest(path.join(candidate, file.name)), file.sha256, 'Original payload changed during QA/privacy');
    record.status = 'PASS'; record.privacyPolicySha256 = policy;
    record.tasks = [...qaResult.tasks, { id: 'privacy', status: 'PASS', durationMs: Date.now() - privacyStarted }];
    writeFileSync(filename, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    // Only this small derived receipt changed; re-scan its final bytes under the same policy.
    const final = await scan(filename, { projectDir: env.READER_PRIVACY_TOOLS, plainFile: true, profile: 'desktop' });
    assert.equal(final.status, 'PASS'); assert.equal(final.scanner.policySha256, policy);
    return { record, qualificationSha256: await fileDigest(filename) };
  } catch (error) { record.status = 'FAIL'; writeFileSync(filename, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 }); throw error; }
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  const { values } = parseArgs({ args, options: { run: { type: 'string' }, attempt: { type: 'string' }, target: { type: 'string' },
    output: { type: 'string' }, 'qa-ref': { type: 'string' }, source: { type: 'string' }, state: { type: 'string' },
    result: { type: 'string' }, expected: { type: 'string' }, candidate: { type: 'string' }, archive: { type: 'string' } } });
  if (action === 'select') {
    const matrix = await selectCheckpoints(Number(values.run), values.attempt ? Number(values.attempt) : undefined, values.target || 'all');
    appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify(matrix)}\ncount=${matrix.length}\n`); return;
  }
  if (action === 'prepare') {
    const state = await prepareCheckpoint({ runId: Number(values.run), attempt: Number(values.attempt), target: values.target, output: values.output, qaRef: values['qa-ref'] || '' });
    const baseline = state.upgradeBaseline;
    appendFileSync(process.env.GITHUB_OUTPUT, `source=${state.binding.sourceRef}\nqa=${state.qaSourceRef}\nverify_upgrade=${state.binding.verifyUpgrade}\n${baseline ? `baseline_run=${baseline.run_id}\nbaseline_artifact=${baseline.artifact_id}\n` : ''}`); return;
  }
  if (action === 'import') { await importQualified(values.target, values.output); return; }
  if (action === 'seal-import') {
    const row = imports[values.target]; assert.ok(row);
    const binding = { sourceRef: row.source_ref, qaSourceRef: row.recheck_qa_source_ref || row.qa_source_ref || row.source_ref,
      workflowSha: process.env.GITHUB_SHA, run: Number(process.env.GITHUB_RUN_ID), attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
      target: values.target, buildOutcome: 'success', includeRuntime: row.include_runtime, enableUpdates: row.enable_updates, verifyUpgrade: row.verify_upgrade };
    await retainCandidate(values.candidate, values.output, { binding, publicKey: readFileSync(new URL('./build-logs-public.pem', import.meta.url)), cloudPublicKey: readFileSync(new URL('./checkpoints-public.pem', import.meta.url)) }); return;
  }
  assert.equal(action, 'qualify');
  const state = ordinaryJson(values.state), expected = ordinaryJson(values.expected);
  await revalidateQualificationInput({ state, expected, runId: Number(values.run), attempt: Number(values.attempt), target: values.target,
    archive: values.archive, qaRef: values['qa-ref'] || '' });
  delete process.env.GITHUB_TOKEN; delete process.env.GH_TOKEN;
  await qualifyCandidate({ source: path.resolve(values.source), state, qaResult: ordinaryJson(values.result),
    expected, candidate: path.resolve(values.candidate) });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
  if (process.env.RUNNER_TEMP) appendFileSync(path.join(process.env.RUNNER_TEMP, 'reader-private-build.log'), `\nCheckpoint stage failed: ${error.stack ?? error.message}\n`, { mode: 0o600 });
  console.error('Cloud checkpoint stage failed; private diagnostics retain the reason.'); process.exitCode = 1;
});
