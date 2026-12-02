import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkpointArtifact, CLOUD_QA_CONTRACT, importQualified, prepareCheckpoint, qualifyCandidate, revalidateQualificationInput, selectCheckpoints } from './cloud-checkpoint.mjs';
import { retainCandidate, restoreCandidate } from './retain-candidate.mjs';
import { recheckPlan } from './recheck-candidate.mjs';
import { linkQaDependencies } from './verify-qa-source.mjs';

const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const cloudKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const RUN = 711, ATTEMPT = 2, WORKFLOW = 'b'.repeat(40), POLICY = 'd'.repeat(64);
function git(source, ...args) { return execFileSync('git', ['-C', source, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
function zip(directory, filename) {
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', `
import pathlib,sys,zipfile
with zipfile.ZipFile(sys.argv[2],'x',compression=zipfile.ZIP_DEFLATED) as archive:
 for file in sorted(pathlib.Path(sys.argv[1]).iterdir()):
  if file.is_file():archive.write(file,file.name)
`, directory, filename], { stdio: ['ignore', 'pipe', 'pipe'] });
}
async function fixture(t, { verifyUpgrade = false, target = 'linux-x64', imported = false } = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'reader-cloud-checkpoint-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), reader = path.join(source, 'apps/reader'); mkdirSync(reader, { recursive: true });
  writeFileSync(path.join(reader, 'package.json'), '{"name":"authored-source-fixture","version":"1.2.3"}\n');
  writeFileSync(path.join(source, '.gitignore'), 'apps/reader/release/\napps/reader/node_modules/\n');
  writeFileSync(path.join(source, '.gitattributes'), '* text eol=lf\n');
  writeFileSync(path.join(source, 'compiled-input.txt'), 'AUTHORED COMPILED INPUT\n');
  mkdirSync(path.join(reader, 'electron/main'), { recursive: true });
  writeFileSync(path.join(reader, 'electron/main/appimage-install.test.ts'), 'AUTHORED ORIGINAL HOST TEST\n');
  git(source, 'init', '-q', '-b', 'main'); git(source, 'config', 'user.name', 'Authored Fixture');
  git(source, 'config', 'user.email', 'fixture@example.invalid'); git(source, 'config', 'core.autocrlf', 'false');
  git(source, 'add', '.'); git(source, 'commit', '-qm', 'authored immutable source');
  const sourceRef = git(source, 'rev-parse', 'HEAD'); mkdirSync(path.join(reader, 'node_modules'));
  const original = path.join(root, 'original'); mkdirSync(original);
  const [platform, arch] = target.split('-'), osName = { darwin: 'mac', win32: 'win', linux: 'linux' }[platform];
  const stem = `Reader-1.2.3-${osName}-${arch}-core`;
  const installers = platform === 'darwin' ? [`${stem}.dmg`, `${stem}.zip`] : platform === 'win32' ? [`${stem}-setup.exe`, `${stem}-portable.exe`] : [`${stem}.AppImage`, `${stem}.deb`];
  const names = [...installers, `desktop-core-${platform}-${arch}${platform === 'darwin' ? '-mac' : platform === 'linux' ? '-linux' : ''}.yml`];
  const artifacts = names.map((name, i) => { const bytes = Buffer.from(`AUTHORED INSTALLER OR FEED ${i}\n`); writeFileSync(path.join(original, name), bytes); return { name, bytes: bytes.length, sha256: hash(bytes) }; });
  const manifest = { schemaVersion: 1, version: '1.2.3', platform, arch, profile: 'core', signing: 'not-verified', artifacts };
  writeFileSync(path.join(original, 'desktop-artifacts.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(path.join(original, 'SHA256SUMS'), `${artifacts.map(a => `${a.sha256}  ${a.name}`).join('\n')}\n`);
  const binding = { sourceRef, qaSourceRef: sourceRef, workflowSha: WORKFLOW, run: RUN, attempt: ATTEMPT, target,
    buildOutcome: 'success', includeRuntime: true, enableUpdates: true, verifyUpgrade };
  const encrypted = path.join(root, 'encrypted');
  const retained = await retainCandidate(original, encrypted, { binding, publicKey: key.publicKey, cloudPublicKey: cloudKey.publicKey });
  const archive = path.join(root, 'checkpoint.zip'); zip(encrypted, archive);
  const run = { id: RUN, run_attempt: ATTEMPT, status: 'completed', conclusion: 'success', event: 'workflow_dispatch', head_branch: 'main', head_sha: WORKFLOW,
    repository: { full_name: 'lwtlab/reader' }, head_repository: { full_name: 'lwtlab/reader' }, path: `.github/workflows/${imported ? 'desktop-checkpoint-import' : 'desktop-candidates'}.yml` };
  const steps = imported ? ['Verify original qualified producer', 'Encrypt imported qualified checkpoint', 'Upload encrypted unqualified build checkpoint']
    : ['Build unsigned candidates without publishing', 'Prepare checksums', 'Encrypt unqualified build checkpoint', 'Upload encrypted unqualified build checkpoint'];
  const jobs = [{ id: 900, run_id: RUN, run_attempt: ATTEMPT, status: 'completed', conclusion: 'success', name: `${imported ? 'import-' : 'compile-'}${target}`,
    steps: steps.map((name, i) => ({ name, number: i + 1, status: 'completed', conclusion: 'success' })) }];
  const artifact = { id: 901, name: `reader-${target}-unqualified-checkpoint-${ATTEMPT}`, digest: `sha256:${hash(readFileSync(archive))}`,
    size_in_bytes: readFileSync(archive).length, expired: false, expires_at: new Date(Date.now() + 86400_000).toISOString(), workflow_run: { id: RUN, head_sha: WORKFLOW } };
  const upgrade = { [target]: { os: 'ubuntu-22.04', run_id: 601, artifact_id: 602, artifact_name: `reader-${target}-candidate`, archive_digest: `sha256:${'a'.repeat(64)}`, source_ref: 'a'.repeat(40), workflow_ref: 'a'.repeat(40) } };
  const importedConfig = { [target]: { source_ref: sourceRef, qa_source_ref: sourceRef, verify_upgrade: verifyUpgrade, enable_updates: true, include_runtime: true } };
  const requests = [], downloads = [], baselineChecks = [];
  const publicFile = value => { const bytes = Buffer.from(JSON.stringify(value)); return { encoding: 'base64', size: bytes.length, content: bytes.toString('base64') }; };
  const get = async endpoint => {
    requests.push(endpoint);
    if (endpoint === `actions/runs/${RUN}` || endpoint === `actions/runs/${RUN}/attempts/${ATTEMPT}`) return run;
    if (endpoint === `actions/runs/${RUN}/attempts/${ATTEMPT}/jobs?per_page=100&page=1`) return { total_count: jobs.length, jobs };
    if (endpoint === `actions/runs/${RUN}/artifacts?per_page=100&page=1`) return { total_count: 1, artifacts: [artifact] };
    if (endpoint === `contents/ci/upgrade-baselines.json?ref=${WORKFLOW}`) return publicFile(upgrade);
    if (endpoint === `contents/ci/checkpoint-import-baselines.json?ref=${WORKFLOW}`) return publicFile(importedConfig);
    if (endpoint === 'actions/artifacts/602') return { id: 602, digest: upgrade[target].archive_digest, size_in_bytes: 10 };
    throw new Error('Unexpected authored metadata endpoint');
  };
  const baseline = path.join(root, 'old-baseline'); mkdirSync(baseline);
  writeFileSync(path.join(baseline, 'desktop-artifacts.json'), '{"authored":"approved baseline"}'); writeFileSync(path.join(baseline, 'SHA256SUMS'), 'authored checksums');
  const baselineZip = path.join(root, 'baseline.zip'); zip(baseline, baselineZip);
  const download = async (meta, out) => { downloads.push(meta.id); copyFileSync(meta.id === 901 ? archive : baselineZip, out); };
  const verifyUpgradeBaseline = async (selected, config) => { assert.equal(selected, target); assert.deepEqual(config, upgrade); baselineChecks.push(selected); };
  const output = path.join(root, 'prepared');
  return { root, source, reader, sourceRef, target, original, artifacts, binding, encrypted, retained, archive, run, jobs, artifact,
    upgrade, importedConfig, requests, downloads, baselineChecks, get, download, verifyUpgradeBaseline, output,
    prepare(overrides = {}) { return prepareCheckpoint({ runId: RUN, attempt: ATTEMPT, target, output, get, download, verifyUpgradeBaseline, ...overrides }); },
  };
}

for (const imported of [false, true]) {
  test(`${imported ? 'imported qualified' : 'compiled'} checkpoint prepare uses the real encrypted ZIP and preserves its exact source/attempt/policy`, async t => {
    const f = await fixture(t, { imported }), state = await f.prepare();
    assert.equal(state.checkpoint.source_ref, f.sourceRef); assert.equal(state.checkpoint.receipt_sha256, f.retained.receiptSha256);
    assert.deepEqual(state.binding, f.binding); assert.deepEqual(f.downloads, [901]); assert.deepEqual(f.baselineChecks, []);
    assert.equal(state.importedFrom !== null, imported); assert.equal(state.upgradeBaseline, null);
    assert.deepEqual(JSON.parse(readFileSync(path.join(f.output, 'expected.json'))), { binding: f.binding, receiptSha256: f.retained.receiptSha256 });
    assert.ok(readdirSync(path.join(f.output, 'encrypted')).includes('cloud-index.enc.json'));
    const selected = await selectCheckpoints(RUN, ATTEMPT, 'all', f.get);
    assert.deepEqual(selected.map(t => t.id), [f.target]);
  });
}

test('upgrade-required checkpoint invokes frozen baseline validation and keeps it mandatory', async t => {
  const f = await fixture(t, { verifyUpgrade: true }), state = await f.prepare();
  assert.equal(state.binding.verifyUpgrade, true); assert.deepEqual(state.upgradeBaseline, f.upgrade[f.target]);
  assert.deepEqual(f.downloads, [901, 602]); assert.deepEqual(f.baselineChecks, [f.target]);
  assert.ok(existsSync(path.join(f.output, 'baseline', 'desktop-artifacts.json')));
});

test('checkpoint metadata rejects foreign source, expiry, wrong artifact/attempt and incomplete producer gates before download', async t => {
  const f = await fixture(t);
  for (const mutate of [
    x => x.run.repository.full_name = 'foreign/repo', x => x.run.head_repository.full_name = 'foreign/repo',
    x => x.run.event = 'pull_request', x => x.run.head_branch = 'untrusted', x => x.run.status = 'in_progress',
    x => x.artifact.expired = true, x => x.artifact.expires_at = new Date(0).toISOString(),
    x => x.artifact.name = `reader-${f.target}-unqualified-checkpoint-1`, x => x.artifact.workflow_run.id++,
    x => x.artifact.workflow_run.head_sha = '8'.repeat(40), x => x.artifact.digest = 'bad',
    x => x.jobs[0].steps[0].conclusion = 'failure', x => x.jobs[0].steps.at(-1).number = 1,
  ]) {
    const item = structuredClone({ run: f.run, artifact: f.artifact, jobs: f.jobs }); mutate(item);
    assert.throws(() => checkpointArtifact(f.target, item.run, item.jobs, [item.artifact]));
  }
  assert.throws(() => checkpointArtifact(f.target, f.run, f.jobs, [f.artifact, f.artifact]));
  for (const [id, attempt] of [[RUN + 1, ATTEMPT], [RUN, ATTEMPT + 1]]) {
    const get = async endpoint => endpoint.startsWith('actions/runs/') ? f.run : f.get(endpoint);
    await assert.rejects(selectCheckpoints(id, attempt, 'all', get));
    await assert.rejects(f.prepare({ runId: id, attempt, get, output: path.join(f.root, `wrong-${id}-${attempt}`) }));
  }
  assert.deepEqual(f.downloads, []);
});

test('selector preserves failed target rows for explicit failure and dispatches no QA for contracts-only producers', async t => {
  const f = await fixture(t);
  f.jobs.push({ ...structuredClone(f.jobs[0]), id: 901, name: 'compile-win32-x64', conclusion: 'failure' });
  assert.deepEqual((await selectCheckpoints(RUN, ATTEMPT, 'all', f.get)).map(t => t.id), ['win32-x64', 'linux-x64']);
  f.jobs.length = 0; assert.deepEqual(await selectCheckpoints(RUN, ATTEMPT, 'all', f.get), []);
  await assert.rejects(selectCheckpoints(RUN, ATTEMPT, 'unknown', f.get));
});

test('runtime-only successful marker excludes only its trusted compile job and permits an empty all matrix', async t => {
  const f = await fixture(t);
  f.jobs[0].steps = [{ name: 'Complete runtime-only verification', number: 1, status: 'completed', conclusion: 'success' }];
  assert.deepEqual(await selectCheckpoints(RUN, ATTEMPT, 'all', f.get), []);
  await assert.rejects(selectCheckpoints(RUN, ATTEMPT, f.target, f.get), /No selected checkpoint platform/);
  f.jobs.push({ ...structuredClone(f.jobs[0]), id: 902, name: 'compile-win32-x64', conclusion: 'failure', steps: [] });
  assert.deepEqual((await selectCheckpoints(RUN, ATTEMPT, 'all', f.get)).map(row => row.id), ['win32-x64']);
  assert.deepEqual(f.downloads, []);
});

test('runtime-only failed, skipped, duplicate, foreign or inexact markers never exempt a checkpoint row', async t => {
  const f = await fixture(t), original = structuredClone(f.jobs[0]);
  const marker = { name: 'Complete runtime-only verification', number: 1, status: 'completed', conclusion: 'success' };
  for (const mutate of [
    job => { job.steps[0].conclusion = 'failure'; },
    job => { job.steps[0].conclusion = 'skipped'; },
    job => { job.steps[0].status = 'in_progress'; },
    job => { job.steps.push({ ...job.steps[0], number: 2 }); },
    job => { job.steps[0].name += ' extra'; },
    job => { job.run_id++; }, job => { job.run_attempt++; },
    job => { job.id = 0; }, job => { job.status = 'in_progress'; },
  ]) {
    const job = { ...structuredClone(original), steps: [structuredClone(marker)] }; mutate(job);
    f.jobs.splice(0, f.jobs.length, job);
    assert.deepEqual((await selectCheckpoints(RUN, ATTEMPT, 'all', f.get)).map(row => row.id), [f.target]);
  }
  f.jobs.splice(0, f.jobs.length, { ...structuredClone(original), steps: [marker] }, structuredClone(original));
  assert.deepEqual((await selectCheckpoints(RUN, ATTEMPT, 'all', f.get)).map(row => row.id), [f.target]);
  f.run.head_repository.full_name = 'foreign/repo';
  await assert.rejects(selectCheckpoints(RUN, ATTEMPT, 'all', f.get));
  const imported = await fixture(t, { imported: true });
  imported.jobs[0].steps.push(marker);
  assert.deepEqual((await selectCheckpoints(RUN, ATTEMPT, 'all', imported.get)).map(row => row.id), [imported.target]);
});

async function qualificationFixture(t, options = {}) {
  const f = await fixture(t, options), state = await f.prepare();
  const expected = { binding: f.binding, receiptSha256: f.retained.receiptSha256 };
  const base = path.join(f.reader, 'release/core'); mkdirSync(base, { recursive: true });
  const candidate = path.join(base, f.target);
  await restoreCandidate(path.join(f.output, 'encrypted'), candidate, { privateKey: cloudKey.privateKey, recipient: 'cloud', ...expected });
  const env = { GITHUB_REPOSITORY: 'lwtlab/reader', GITHUB_REF: 'refs/heads/main', GITHUB_WORKFLOW_REF: 'lwtlab/reader/.github/workflows/desktop-recheck.yml@refs/heads/main',
    GITHUB_SHA: 'e'.repeat(40), GITHUB_RUN_ID: '800', GITHUB_RUN_ATTEMPT: '3' };
  const stages = ['materialize', ...recheckPlan(f.target, { source: f.source, sourceRef: f.sourceRef,
    verifyUpgrade: f.binding.verifyUpgrade, baseline: path.join(f.root, 'baseline') }).filter(stage => stage.id !== 'privacy').map(stage => stage.id)];
  const qaResult = { schemaVersion: 1, kind: 'reader-local-candidate-recheck', status: 'PASS', qualification: 'UNQUALIFIED', phase: 'PRE_PRIVACY_COMPLETE',
    binding: f.binding, retentionSha256: expected.receiptSha256, qaSourceRef: state.qaSourceRef, verifyUpgrade: f.binding.verifyUpgrade,
    execution: { repository: env.GITHUB_REPOSITORY, workflowSha: env.GITHUB_SHA, run: 800, attempt: 3 },
    tasks: stages.map(id => ({ id, status: 'PASS', durationMs: 1 })) };
  const auditCalls = [], scanCalls = [];
  const audit = async directory => { auditCalls.push(directory); return [{ status: 'PASS', scanner: { policySha256: POLICY }, durationMs: 3 }]; };
  const scan = async filename => { scanCalls.push(filename); return { status: 'PASS', scanner: { policySha256: POLICY } }; };
  return { ...f, state, expected, candidate, env, qaResult, auditCalls, scanCalls, audit, scan,
    qualify(overrides = {}) { return qualifyCandidate({ source: f.source, state, expected, candidate, qaResult, env, audit, scan, ...overrides }); } };
}

test('cloud qualification runs actual restored-byte and Git guards, then scans derived PASS under the same policy', async t => {
  const f = await qualificationFixture(t), result = await f.qualify();
  assert.equal(result.record.status, 'PASS'); assert.equal(result.record.contractSha256, CLOUD_QA_CONTRACT);
  assert.equal(result.record.privacyPolicySha256, POLICY); assert.equal(result.record.sourceRef, f.sourceRef);
  assert.equal(result.record.attempt, 3); assert.equal(result.record.tasks.at(-1).id, 'privacy');
  assert.equal(result.qualificationSha256, hash(readFileSync(path.join(f.candidate, 'desktop-requalification.json'))));
  assert.deepEqual(f.auditCalls, [f.candidate]); assert.deepEqual(f.scanCalls, [path.join(f.candidate, 'desktop-requalification.json')]);
  assert.equal(JSON.parse(readFileSync(path.join(f.candidate, 'UNQUALIFIED.json'))).status, 'UNQUALIFIED', 'The source checkpoint never becomes a qualified object');
  for (const artifact of f.artifacts) assert.equal(hash(readFileSync(path.join(f.candidate, artifact.name))), artifact.sha256);
});

test('qualification rejects missing stages, status/policy downgrade, mismatched binding, run attempt and workflow environment', async t => {
  const f = await qualificationFixture(t, { verifyUpgrade: true });
  for (const mutate of [
    x => x.qaResult.status = 'FAIL', x => x.qaResult.qualification = 'PASS', x => x.qaResult.phase = 'unknown',
    x => x.qaResult.kind = 'untrusted', x => x.qaResult.schemaVersion = 2,
    x => x.qaResult.retentionSha256 = '0'.repeat(64), x => x.qaResult.tasks.pop(),
    x => x.qaResult.tasks[0].status = 'NOT_RUN', x => x.qaResult.tasks[0].durationMs = -1,
    x => x.qaResult.verifyUpgrade = false, x => x.qaResult.qaSourceRef = '0'.repeat(40),
    x => x.qaResult.binding.sourceRef = '0'.repeat(40), x => x.expected.receiptSha256 = '0'.repeat(64),
    x => x.state.checkpoint.source_ref = '0'.repeat(40), x => x.state.binding.target = 'darwin-arm64',
    x => x.env.GITHUB_REPOSITORY = 'other/repo', x => x.env.GITHUB_REF = 'refs/heads/other',
    x => x.env.GITHUB_WORKFLOW_REF = 'lwtlab/reader/.github/workflows/other.yml@refs/heads/main',
    x => x.env.GITHUB_SHA = '0'.repeat(40), x => x.env.GITHUB_RUN_ID = '801', x => x.env.GITHUB_RUN_ATTEMPT = '4',
  ]) {
    const input = structuredClone({ qaResult: f.qaResult, state: f.state, expected: f.expected, env: f.env }); mutate(input);
    await assert.rejects(f.qualify(input));
    assert.equal(existsSync(path.join(f.candidate, 'desktop-requalification.json')), false);
  }
  assert.deepEqual(f.auditCalls, []);
});

test('mutated restored payload and dirty compiled source cannot qualify before privacy', async t => {
  const f = await qualificationFixture(t), file = path.join(f.candidate, f.artifacts[0].name), original = readFileSync(file);
  writeFileSync(file, Buffer.alloc(original.length, 88)); await assert.rejects(f.qualify());
  writeFileSync(file, original);
  writeFileSync(path.join(f.source, 'compiled-input.txt'), 'MUTATED COMPILED INPUT\n'); await assert.rejects(f.qualify());
  assert.deepEqual(f.auditCalls, []); assert.equal(existsSync(path.join(f.candidate, 'desktop-requalification.json')), false);
});

test('failed final scan, changed policy and payload mutation during audit leave a FAIL receipt', async t => {
  for (const failure of ['scan-fail', 'policy-change', 'late-payload-mutation', 'audit-throws']) {
    const f = await qualificationFixture(t);
    const audit = async directory => {
      if (failure === 'audit-throws') throw new Error('AUTHORED SCANNER FAILURE');
      if (failure === 'late-payload-mutation') writeFileSync(path.join(directory, f.artifacts[0].name), 'MUTATED AFTER QA');
      return [{ status: 'PASS', scanner: { policySha256: POLICY }, durationMs: 1 }];
    };
    const scan = async () => ({ status: failure === 'scan-fail' ? 'FAIL' : 'PASS', scanner: { policySha256: failure === 'policy-change' ? 'f'.repeat(64) : POLICY } });
    await assert.rejects(f.qualify({ audit, scan }));
    assert.equal(JSON.parse(readFileSync(path.join(f.candidate, 'desktop-requalification.json'))).status, 'FAIL');
  }
});


test('a real reviewed QA-only sibling commit can requalify identical payloads without changing the original source receipt', async t => {
  const f = await qualificationFixture(t), qa = path.join(f.root, 'qa-source');
  execFileSync('git', ['clone', '--quiet', '--no-hardlinks', f.source, qa], { stdio: ['ignore', 'pipe', 'pipe'] });
  git(qa, 'config', 'user.name', 'Authored Fixture'); git(qa, 'config', 'user.email', 'fixture@example.invalid');
  git(qa, 'config', 'core.autocrlf', 'false');
  writeFileSync(path.join(qa, 'apps/reader/electron/main/appimage-install.test.ts'), 'AUTHORED REVIEWED QA CORRECTION\n');
  git(qa, 'add', '.'); git(qa, 'commit', '-qm', 'reviewed original host test correction');
  const qaRef = git(qa, 'rev-parse', 'HEAD');
  linkQaDependencies({ source: f.source, sourceRef: f.sourceRef, qaSource: qa, qaRef });
  f.state.qaSourceRef = qaRef; f.qaResult.qaSourceRef = qaRef;
  const result = await f.qualify();
  assert.equal(result.record.status, 'PASS'); assert.equal(result.record.sourceRef, f.sourceRef); assert.equal(result.record.qaSourceRef, qaRef);
  assert.deepEqual(result.record.changedQaPaths, ['apps/reader/electron/main/appimage-install.test.ts']);
  assert.equal(JSON.parse(readFileSync(path.join(f.candidate, 'UNQUALIFIED.json'))).binding.qaSourceRef, f.sourceRef);
  const receipt = JSON.parse(readFileSync(path.join(f.candidate, 'desktop-qa-source.json')));
  assert.equal(receipt.applicationSourceSha, f.sourceRef); assert.equal(receipt.qaSourceSha, qaRef);
});

test('imported checkpoint cannot weaken frozen source, upgrade or runtime policy', async t => {
  for (const field of ['source_ref', 'qa_source_ref', 'verify_upgrade', 'enable_updates', 'include_runtime']) {
    const f = await fixture(t, { imported: true, verifyUpgrade: true });
    f.importedConfig[f.target][field] = field.endsWith('_ref') ? '0'.repeat(40) : false;
    await assert.rejects(f.prepare());
    assert.equal(existsSync(path.join(f.output, 'state.json')), false);
    assert.deepEqual(f.baselineChecks, [], 'No later baseline or QA stage runs after import policy mismatch');
  }
});


async function revalidationFixture(t, options = {}) {
  const f = await fixture(t, options);
  if (options.imported) {
    // Preserve the historical producer QA and select the corrected recheck QA separately.
    f.importedConfig[f.target].qa_source_ref = 'a'.repeat(40);
    f.importedConfig[f.target].recheck_qa_source_ref = f.binding.qaSourceRef;
  }
  const selectedQa = options.qaRef || '';
  const state = await f.prepare({ qaRef: selectedQa });
  const expected = JSON.parse(readFileSync(path.join(f.output, 'expected.json')));
  const archive = path.join(f.output, 'checkpoint.zip');
  return { ...f, state, expected, selectedQa, preparedArchive: archive,
    revalidate(overrides = {}) { return revalidateQualificationInput({ state, expected, runId: RUN, attempt: ATTEMPT,
      target: f.target, archive, qaRef: selectedQa, get: f.get, ...overrides }); } };
}

for (const imported of [false, true]) {
  test(`post-QA ${imported ? 'imported' : 'compiled'} input revalidation reads the original ZIP receipt and immutable API authority again`, async t => {
    const f = await revalidationFixture(t, { imported, verifyUpgrade: true, qaRef: 'c'.repeat(40) });
    f.requests.length = 0;
    assert.equal(await f.revalidate(), f.state);
    assert.ok(f.requests.includes(`actions/runs/${RUN}/attempts/${ATTEMPT}`));
    assert.ok(f.requests.includes(`actions/runs/${RUN}/artifacts?per_page=100&page=1`));
    assert.ok(f.requests.includes(`contents/ci/upgrade-baselines.json?ref=${WORKFLOW}`));
    assert.deepEqual(f.downloads, [901, 602], 'Revalidation reuses the downloaded original ZIP rather than downloading new bytes');
    if (imported) {
      assert.equal(f.state.importedFrom.qa_source_ref, 'a'.repeat(40));
      assert.equal(f.state.importedFrom.recheck_qa_source_ref, f.binding.qaSourceRef);
      assert.ok(f.requests.includes(`contents/ci/checkpoint-import-baselines.json?ref=${WORKFLOW}`));
    }
  });
}

test('post-QA original ZIP or local self-reported state cannot replace the independently re-read receipt', async t => {
  const f = await revalidationFixture(t, { verifyUpgrade: true });
  for (const mutate of [
    x => x.state.checkpoint.archive_digest = `sha256:${'0'.repeat(64)}`,
    x => x.state.checkpoint.receipt_sha256 = '0'.repeat(64),
    x => x.expected.receiptSha256 = '0'.repeat(64),
    x => { x.state.binding.sourceRef = '0'.repeat(40); x.expected.binding.sourceRef = '0'.repeat(40); },
    x => { x.state.binding.verifyUpgrade = false; x.expected.binding.verifyUpgrade = false; x.state.upgradeBaseline = null; },
    x => x.state.qaSourceRef = '0'.repeat(40),
    x => x.state.upgradeBaseline.artifact_id++,
    x => x.state.importedFrom = { source_ref: '0'.repeat(40) },
  ]) {
    const input = structuredClone({ state: f.state, expected: f.expected }); mutate(input);
    await assert.rejects(f.revalidate(input));
  }
  const original = readFileSync(f.preparedArchive);
  // ZIP readers allow trailing data; a still-decodable original must still match its exact API hash.
  writeFileSync(f.preparedArchive, Buffer.concat([original, Buffer.from('AUTHORED APPENDED AFTER QA')]));
  await assert.rejects(f.revalidate());
  writeFileSync(f.preparedArchive, original);
  assert.equal(await f.revalidate(), f.state);
});

test('post-QA source API, exact attempt, explicit QA selection and frozen upgrade table cannot drift', async t => {
  const f = await revalidationFixture(t, { verifyUpgrade: true, qaRef: 'c'.repeat(40) });
  for (const override of [{ runId: RUN + 1 }, { attempt: ATTEMPT + 1 }, { target: 'win32-x64' }, { qaRef: '' }, { qaRef: 'd'.repeat(40) }]) {
    await assert.rejects(f.revalidate(override));
  }
  for (const mutate of [
    x => x.run.repository.full_name = 'foreign/repo',
    x => x.run.head_repository.full_name = 'foreign/repo',
    x => x.run.head_branch = 'untrusted',
    x => x.run.head_sha = '0'.repeat(40),
    x => x.run.run_attempt++,
    x => x.artifact.workflow_run.id++,
    x => x.artifact.name = `reader-${f.target}-unqualified-checkpoint-1`,
    x => x.artifact.expired = true,
    x => x.artifact.digest = `sha256:${'0'.repeat(64)}`,
    x => x.jobs[0].conclusion = 'failure',
    x => x.upgrade[f.target].archive_digest = `sha256:${'0'.repeat(64)}`,
  ]) {
    const remote = structuredClone({ run: f.run, artifact: f.artifact, jobs: f.jobs, upgrade: f.upgrade }); mutate(remote);
    const get = async endpoint => {
      if (endpoint === `actions/runs/${RUN}/attempts/${ATTEMPT}`) return remote.run;
      if (endpoint.endsWith('/jobs?per_page=100&page=1')) return { total_count: remote.jobs.length, jobs: remote.jobs };
      if (endpoint.endsWith('/artifacts?per_page=100&page=1')) return { total_count: 1, artifacts: [remote.artifact] };
      if (endpoint === `contents/ci/upgrade-baselines.json?ref=${WORKFLOW}`) {
        const bytes = Buffer.from(JSON.stringify(remote.upgrade)); return { encoding: 'base64', size: bytes.length, content: bytes.toString('base64') };
      }
      throw new Error('Unexpected authority read');
    };
    await assert.rejects(f.revalidate({ get }));
  }
});

test('post-QA imported approval cannot be edited or replaced in the local state', async t => {
  const f = await revalidationFixture(t, { imported: true });
  for (const mutate of [
    x => x.importedFrom.source_ref = '0'.repeat(40),
    x => x.importedFrom.qa_source_ref = '0'.repeat(40),
    x => x.importedFrom.recheck_qa_source_ref = '0'.repeat(40),
    x => x.importedFrom.verify_upgrade = true,
    x => x.importedFrom = null,
  ]) {
    const state = structuredClone(f.state); mutate(state);
    await assert.rejects(f.revalidate({ state }));
  }
});

for (const target of ['linux-x64', 'win32-x64', 'darwin-arm64']) {
  test(`historical ${target} import verifies its actual target upgrade gate, not the other skipped platform step`, async t => {
    const f = await fixture(t, { target });
    const originalZip = path.join(f.root, 'qualified.zip'); zip(f.original, originalZip);
    const artifact = { ...f.artifact, name: `reader-${target}-candidate`, digest: `sha256:${hash(readFileSync(originalZip))}`,
      size_in_bytes: readFileSync(originalZip).length };
    const approved = { run_id: RUN, artifact_id: artifact.id, artifact_name: artifact.name, archive_digest: artifact.digest,
      source_ref: f.sourceRef, workflow_ref: WORKFLOW, verify_upgrade: true };
    const upgradeName = target === 'linux-x64' ? 'Verify actual Linux installer version upgrade' : 'Verify actual installer version upgrade';
    const otherName = target === 'linux-x64' ? 'Verify actual installer version upgrade' : 'Verify actual Linux installer version upgrade';
    const job = { ...f.jobs[0], name: target, steps: [
      { name: otherName, number: 1, conclusion: 'skipped' },
      { name: upgradeName, number: 2, conclusion: 'success' },
      { name: 'Audit final candidate files before upload', number: 3, conclusion: 'success' },
      { name: 'Upload privacy-checked candidate artifacts only', number: 4, conclusion: 'success' },
    ] };
    const run = { ...f.run, path: '.github/workflows/desktop-candidates.yml' };
    const get = async endpoint => {
      if (endpoint === `actions/runs/${RUN}`) return run;
      if (endpoint === `actions/artifacts/${artifact.id}`) return artifact;
      if (endpoint === `actions/runs/${RUN}/jobs?per_page=100&page=1`) return { total_count: 1, jobs: [job] };
      throw Error('Unexpected historical import authority');
    };
    const downloads = [];
    const download = async (metadata, output) => { downloads.push(metadata.id); copyFileSync(originalZip, output); };
    const output = path.join(f.root, 'imported-historical');
    assert.deepEqual(await importQualified(target, output, { get, download, approved }), approved);
    assert.ok(existsSync(path.join(output, 'candidate/desktop-artifacts.json')));
    assert.deepEqual(downloads, [artifact.id]);
    for (const conclusion of ['skipped', 'failure']) {
      job.steps[1].conclusion = conclusion;
      await assert.rejects(importQualified(target, path.join(f.root, `rejected-${conclusion}`), { get, download, approved }));
    }
    job.steps[1].conclusion = 'success'; job.steps.push({ ...job.steps[1] });
    await assert.rejects(importQualified(target, path.join(f.root, 'ambiguous'), { get, download, approved }));
    assert.deepEqual(downloads, [artifact.id], 'Invalid target upgrade gates must fail before downloading bytes');
  });
}
