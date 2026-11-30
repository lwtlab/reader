import assert from 'node:assert/strict';
import test from 'node:test';
import { collectCheckpointExecution, REQUALIFICATION_STEPS, validateRequalificationBaseline, verifyCheckpointExecution } from './requalification-contract.mjs';
import { verifyBaseline, verifyCandidateOnline } from './verify-portable-baseline.mjs';
import { verifyUpdateCandidate, verifyUpdateCandidateOnline } from './verify-update-candidate.mjs';

function fixture(target = 'linux-x64', kind = 'compiled') {
  const imported = kind === 'imported-qualified';
  const checkpoint = { kind, run_id: 100, attempt: 2, artifact_id: 200,
    artifact_name: `reader-${target}-unqualified-checkpoint-2`, archive_digest: `sha256:${'a'.repeat(64)}`,
    workflow_ref: 'b'.repeat(40), source_ref: 'c'.repeat(40), receipt_sha256: 'd'.repeat(64) };
  const baseline = { os: { 'linux-x64': 'ubuntu-22.04', 'win32-x64': 'windows-latest', 'darwin-arm64': 'macos-15', 'darwin-x64': 'macos-15-intel' }[target],
    run_id: 101, attempt: 1, artifact_id: 201, artifact_name: `reader-${target}-candidate-1`, archive_digest: `sha256:${'e'.repeat(64)}`,
    source_ref: checkpoint.source_ref, workflow_ref: 'f'.repeat(40), producer_kind: 'desktop-recheck-v1',
    version: '1.2.3', profile: 'core', update_policy: target.startsWith('darwin-') ? 'signed-stable-v1' : 'project-authenticated-v1',
    requalification: { checkpoint, qa_source_ref: '1'.repeat(40), contract_sha256: '2'.repeat(64), qualification_sha256: '3'.repeat(64) } };
  const run = { id: baseline.run_id, run_attempt: 1, status: 'completed', conclusion: 'success', event: 'workflow_run',
    path: '.github/workflows/desktop-recheck.yml', repository: { full_name: 'lwtlab/reader' }, head_repository: { full_name: 'lwtlab/reader' },
    head_branch: 'main', head_sha: baseline.workflow_ref };
  const steps = names => names.map((name, i) => ({ name, number: i + 1, conclusion: 'success', status: 'completed' }));
  const jobs = [{ id: 301, run_id: run.id, run_attempt: run.run_attempt, name: target, status: 'completed', conclusion: 'success', steps: steps(REQUALIFICATION_STEPS) }];
  const artifact = { id: baseline.artifact_id, name: baseline.artifact_name, workflow_run: { id: run.id, head_sha: run.head_sha }, digest: baseline.archive_digest, expired: false };
  const origin = { run: { ...run, id: checkpoint.run_id, run_attempt: checkpoint.attempt, event: 'workflow_dispatch',
    path: `.github/workflows/${imported ? 'desktop-checkpoint-import' : 'desktop-candidates'}.yml`, head_sha: checkpoint.workflow_ref },
    jobs: [{ id: 300, run_id: checkpoint.run_id, run_attempt: checkpoint.attempt, name: `${imported ? 'import-' : 'compile-'}${target}`, status: 'completed', conclusion: 'success', steps: steps(imported
      ? ['Verify original qualified producer', 'Encrypt imported qualified checkpoint', 'Upload encrypted unqualified build checkpoint']
      : ['Build unsigned candidates without publishing', 'Prepare checksums', 'Encrypt unqualified build checkpoint', 'Upload encrypted unqualified build checkpoint']) }] };
  return { target, baseline, run, jobs, artifact, origin,
    invoke(value = this) { return verifyBaseline(target, value.run, value.artifact, value.jobs, { [target]: value.baseline }, value.origin); } };
}

for (const target of ['linux-x64', 'win32-x64', 'darwin-arm64', 'darwin-x64']) for (const kind of ['compiled', 'imported-qualified']) {
  test(`${target} ${kind}: a separately reviewed cloud qualification preserves its original binary identity`, () => {
    const f = fixture(target, kind);
    assert.equal(validateRequalificationBaseline(target, f.baseline), f.baseline.requalification);
    assert.equal(verifyCheckpointExecution(target, f.origin.run, f.origin.jobs, f.baseline.requalification.checkpoint), f.baseline.requalification.checkpoint);
    assert.equal(f.invoke(), f.baseline);
    const manual = structuredClone({ ...f, invoke: undefined }); manual.run.event = 'workflow_dispatch'; assert.equal(f.invoke(manual), manual.baseline);
    if (!target.startsWith('darwin-')) {
      assert.equal(verifyUpdateCandidate(target, f.run, f.artifact, f.jobs, { [target]: f.baseline }, f.origin), f.baseline);
      assert.throws(() => verifyUpdateCandidate(target, f.run, f.artifact, f.jobs, { [target]: f.baseline }));
    }
  });
}

test('green metadata alone cannot replace original execution, private source, exact digest or real final gates', () => {
  for (const mutate of [
    f => delete f.origin,
    f => f.baseline.source_ref = '9'.repeat(40),
    f => f.baseline.artifact_name = f.baseline.requalification.checkpoint.artifact_name,
    f => f.artifact.expired = true,
    f => f.artifact.digest = `sha256:${'0'.repeat(64)}`,
    f => f.run.event = 'pull_request',
    f => f.run.head_branch = 'untrusted',
    f => f.run.head_sha = '9'.repeat(40),
    f => f.run.run_attempt++, f => delete f.baseline.attempt,
    f => f.jobs[0].run_attempt++,
    f => f.jobs[0].conclusion = 'failure',
    f => f.jobs[0].steps[2].conclusion = 'skipped',
    f => f.jobs[0].steps[3].conclusion = 'failure',
    f => f.jobs[0].steps[4].number = 2,
    f => f.jobs[0].steps.splice(0, 1),
    f => f.jobs[0].steps.push({ ...f.jobs[0].steps[0] }),
    f => f.jobs.push({ ...f.jobs[0], id: 888 }),
  ]) { const f = fixture(); mutate(f); assert.throws(() => f.invoke()); }
});

test('checkpoint identity is bound to the original exact attempt and successful compilation/import', () => {
  for (const kind of ['compiled', 'imported-qualified']) for (const mutate of [
    f => f.origin.run.id++, f => f.origin.run.run_attempt++, f => f.origin.run.status = 'in_progress',
    f => f.origin.run.head_branch = 'other', f => f.origin.run.event = 'pull_request',
    f => f.origin.run.path = '.github/workflows/other.yml', f => f.origin.run.head_sha = '8'.repeat(40),
    f => f.origin.run.repository.full_name = 'foreign/repo',
    f => f.origin.jobs[0].run_id++, f => f.origin.jobs[0].run_attempt++,
    f => f.origin.jobs[0].conclusion = 'failure', f => f.origin.jobs[0].steps[0].conclusion = 'failure',
    f => f.origin.jobs[0].steps[1].conclusion = 'skipped', f => f.origin.jobs[0].steps.at(-1).number = 1,
  ]) { const f = fixture('linux-x64', kind); mutate(f); assert.throws(() => f.invoke()); }
});

test('closed reviewed tuples reject unknown fields, wrong kinds, incomplete hashes and legacy downgrade', () => {
  for (const mutate of [
    f => f.baseline.producer_kind = 'unknown', f => f.baseline.extra = true,
    f => delete f.baseline.requalification, f => f.baseline.requalification.extra = true,
    f => f.baseline.requalification.contract_sha256 = 'short', f => f.baseline.requalification.qualification_sha256 = 'short',
    f => f.baseline.requalification.qa_source_ref = 'main', f => f.baseline.requalification.checkpoint.extra = true,
    f => f.baseline.requalification.checkpoint.kind = 'raw', f => f.baseline.requalification.checkpoint.receipt_sha256 = 'short',
    f => f.baseline.requalification.checkpoint.attempt = 0,
    f => f.baseline.requalification.checkpoint.attempt++,
    f => f.baseline.attempt++,
    f => f.baseline.requalification.checkpoint.artifact_name = `reader-${f.target}-candidate`,
    f => { delete f.baseline.producer_kind; },
  ]) { const f = fixture(); mutate(f); assert.throws(() => f.invoke()); }
});

test('origin collector binds exact attempts, paginates complete jobs and does not demand expired ciphertext', async () => {
  const f = fixture(), calls = [];
  const get = async endpoint => {
    calls.push(endpoint);
    if (endpoint.endsWith('/attempts/2')) return f.origin.run;
    assert.match(endpoint, /\/attempts\/2\/jobs\?per_page=100&page=[12]$/);
    if (endpoint.endsWith('page=1')) return { total_count: 101, jobs: Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })) };
    return { total_count: 101, jobs: [{ id: 200 }] };
  };
  const origin = await collectCheckpointExecution(f.baseline.requalification.checkpoint, get);
  assert.equal(origin.jobs.length, 101); assert.equal(calls.length, 3);
  assert.ok(calls.every(path => !path.includes('/artifacts')));
  for (const response of [{ total_count: 2, jobs: [{ id: 1 }] }, { total_count: 401, jobs: [] }, { total_count: 2, jobs: [{ id: 1 }, { id: 1 }] }]) {
    await assert.rejects(collectCheckpointExecution(f.baseline.requalification.checkpoint, async endpoint => endpoint.endsWith('/attempts/2') ? f.origin.run : response));
  }
});


test('production native and update consumers preserve an approved attempt after a later failed rerun', async () => {
  const f = fixture(), before = { fetch: globalThis.fetch, repository: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN, log: console.log };
  const endpoints = [], messages = [];
  let qualifiedJobsTotal = 1;
  try {
    process.env.GITHUB_REPOSITORY = 'lwtlab/reader'; process.env.GITHUB_TOKEN = 'AUTHORED-READ-ONLY-TOKEN';
    console.log = message => messages.push(message);
    globalThis.fetch = async (url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer AUTHORED-READ-ONLY-TOKEN');
      const endpoint = url.replace('https://api.github.com/repos/lwtlab/reader/', ''); endpoints.push(endpoint);
      if (endpoint === 'actions/runs/101') return Response.json({ ...f.run, run_attempt: 2, conclusion: 'failure' });
      if (endpoint === 'actions/runs/101/attempts/1') return Response.json(f.run);
      if (endpoint === 'actions/artifacts/201') return Response.json(f.artifact);
      if (endpoint === 'actions/runs/101/jobs?per_page=100') return Response.json({ total_count: 1, jobs: f.jobs.map(job => ({ ...job, run_attempt: 2, conclusion: 'failure' })) });
      if (endpoint === 'actions/runs/101/attempts/1/jobs?per_page=100') return Response.json({ total_count: qualifiedJobsTotal, jobs: f.jobs });
      if (endpoint === 'actions/runs/100/attempts/2') return Response.json(f.origin.run);
      if (endpoint === 'actions/runs/100/attempts/2/jobs?per_page=100&page=1') return Response.json({ total_count: 1, jobs: f.origin.jobs });
      throw new Error('Unexpected endpoint');
    };
    for (const online of [verifyCandidateOnline, verifyUpdateCandidateOnline]) await online(f.target, { [f.target]: f.baseline });
    assert.ok(endpoints.includes('actions/runs/101/attempts/1'));
    assert.ok(endpoints.includes('actions/runs/101/attempts/1/jobs?per_page=100'));
    assert.ok(!endpoints.includes('actions/runs/101') && !endpoints.includes('actions/runs/101/jobs?per_page=100'),
      'A later failed attempt cannot invalidate the approved earlier successful platform');
    assert.ok(endpoints.includes('actions/runs/100/attempts/2/jobs?per_page=100&page=1'));
    assert.ok(!endpoints.some(value => value.includes('artifacts/200')), 'Expired source envelopes are not needed by final consumers');
    assert.ok(!messages.join('').includes('TOKEN'));
    qualifiedJobsTotal = 2;
    for (const online of [verifyCandidateOnline, verifyUpdateCandidateOnline]) await assert.rejects(online(f.target, { [f.target]: f.baseline }));
    qualifiedJobsTotal = 1;
    f.run.run_attempt++;
    for (const online of [verifyCandidateOnline, verifyUpdateCandidateOnline]) await assert.rejects(online(f.target, { [f.target]: f.baseline }));
    f.run.run_attempt--;
    f.origin.run.run_attempt++;
    for (const online of [verifyCandidateOnline, verifyUpdateCandidateOnline]) await assert.rejects(online(f.target, { [f.target]: f.baseline }));
  } finally {
    globalThis.fetch = before.fetch; console.log = before.log;
    if (before.repository === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = before.repository;
    if (before.token === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = before.token;
  }
});
