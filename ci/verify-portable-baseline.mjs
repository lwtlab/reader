import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectCheckpointExecution, REQUALIFICATION_STEPS, validateRequalificationBaseline, verifyCheckpointExecution, verifyOrderedSteps } from './requalification-contract.mjs';

export const baselines = JSON.parse(readFileSync(new URL('./portable-baselines.json', import.meta.url), 'utf8'));
export function verifyBaseline(target, run, artifact, jobs, approved = baselines, originExecution) {
  const baseline = approved[target];
  assert.ok(baseline, 'Unsupported candidate target');
  assert.equal(run.id, baseline.run_id);
  assert.equal(run.status, 'completed');
  assert.equal(run.repository.full_name, 'lwtlab/reader');
  assert.equal(run.head_repository.full_name, 'lwtlab/reader');
  const requalified = Object.hasOwn(baseline, 'producer_kind');
  if (requalified) {
    const record = validateRequalificationBaseline(target, baseline);
    assert.equal(run.path, '.github/workflows/desktop-recheck.yml');
    assert.ok(['workflow_dispatch', 'workflow_run'].includes(run.event));
    assert.ok(originExecution, 'Original checkpoint execution is required');
    verifyCheckpointExecution(target, originExecution.run, originExecution.jobs, record.checkpoint);
  } else {
    assert.equal(run.path, '.github/workflows/desktop-candidates.yml');
    assert.equal(run.event, 'workflow_dispatch');
  }
  assert.equal(run.head_branch, 'main');
  assert.equal(run.head_sha, baseline.workflow_ref);
  const job = jobs.find(job => job.name === target);
  assert.equal(job?.conclusion, 'success', 'Only a successful platform job is approved');
  if (requalified) {
    assert.equal(run.run_attempt, baseline.attempt, 'Qualified execution attempt differs from the reviewed tuple');
    assert.equal(jobs.filter(item => item.name === target).length, 1, 'Ambiguous qualified target job');
    assert.equal(job.run_id, baseline.run_id);
    assert.equal(job.run_attempt, run.run_attempt);
    verifyOrderedSteps(job, REQUALIFICATION_STEPS);
  }
  const upload = job.steps.find(step => step.name === 'Upload privacy-checked candidate artifacts only');
  if (upload) {
    assert.equal(upload.conclusion, 'success', 'Candidate upload must succeed');
    const audit = job.steps.find(step => step.name === 'Audit final candidate files before upload');
    assert.equal(audit?.conclusion, 'success', 'Final candidate privacy audit must succeed');
    assert.ok(Number.isInteger(audit.number) && audit.number > 0);
    assert.ok(Number.isInteger(upload.number) && upload.number > audit.number, 'Final privacy audit must precede upload');
  } else {
    // Historical producer commits used this name; the pinned workflow SHA still applies.
    assert.ok(job.steps.some(step => step.name === 'Upload verified candidate artifacts only' && step.conclusion === 'success'));
  }
  assert.equal(artifact.id, baseline.artifact_id);
  assert.equal(artifact.name, baseline.artifact_name);
  assert.equal(artifact.workflow_run.id, baseline.run_id);
  assert.equal(artifact.workflow_run.head_sha, baseline.workflow_ref);
  assert.equal(artifact.digest, baseline.archive_digest);
  assert.equal(artifact.expired, false);
  return baseline;
}

export async function verifyCandidateOnline(target, approved = baselines) {
  const baseline = approved[target];
  assert.ok(baseline);
  assert.equal(process.env.GITHUB_REPOSITORY, 'lwtlab/reader');
  assert.ok(process.env.GITHUB_TOKEN);
  async function get(endpoint) {
    const response = await fetch(`https://api.github.com/repos/lwtlab/reader/${endpoint}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(30_000),
    });
    assert.ok(response.ok, `Candidate API: ${response.status}`);
    return response.json();
  }
  const record = Object.hasOwn(baseline, 'producer_kind') ? validateRequalificationBaseline(target, baseline) : null;
  const execution = `actions/runs/${baseline.run_id}${record ? `/attempts/${baseline.attempt}` : ''}`;
  const [run, artifact, jobs] = await Promise.all([
    get(execution),
    get(`actions/artifacts/${baseline.artifact_id}`),
    get(`${execution}/jobs?per_page=100`),
  ]);
  if (record) assert.equal(jobs.total_count, jobs.jobs.length, 'Incomplete qualified-job collection');
  const originExecution = record
    ? await collectCheckpointExecution(record.checkpoint, get) : undefined;
  verifyBaseline(target, run, artifact, jobs.jobs, approved, originExecution);
  console.log('Approved candidate identity, successful upload gate, archive digest and retention verified');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await verifyCandidateOnline(process.env.PORTABLE_TARGET);
}
