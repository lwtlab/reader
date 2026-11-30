import assert from 'node:assert/strict';

const REPOSITORY = 'lwtlab/reader';
const SHA = /^[a-f0-9]{40}$/;
const HASH = /^[a-f0-9]{64}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const hosts = Object.freeze({ 'darwin-arm64': 'macos-15', 'darwin-x64': 'macos-15-intel', 'win32-x64': 'windows-latest', 'linux-x64': 'ubuntu-22.04' });
const positive = value => Number.isSafeInteger(value) && value > 0;
const closed = (value, keys) => assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), 'Unexpected requalification fields');

export const REQUALIFICATION_STEPS = Object.freeze([
  'Verify checkpoint identity and encrypted archive',
  'Restore encrypted checkpoint without retaining its key',
  'Execute complete native QA without compilation',
  'Audit final candidate files before upload',
  'Upload privacy-checked candidate artifacts only',
]);
const producers = Object.freeze({
  compiled: { workflow: '.github/workflows/desktop-candidates.yml', prefix: 'compile-', steps: [
    'Build unsigned candidates without publishing', 'Prepare checksums',
    'Encrypt unqualified build checkpoint', 'Upload encrypted unqualified build checkpoint',
  ] },
  'imported-qualified': { workflow: '.github/workflows/desktop-checkpoint-import.yml', prefix: 'import-', steps: [
    'Verify original qualified producer', 'Encrypt imported qualified checkpoint',
    'Upload encrypted unqualified build checkpoint',
  ] },
});

export function validateCheckpoint(target, checkpoint) {
  assert.ok(Object.hasOwn(hosts, target), 'Unsupported requalification target');
  closed(checkpoint, ['kind', 'run_id', 'attempt', 'artifact_id', 'artifact_name', 'archive_digest', 'workflow_ref', 'source_ref', 'receipt_sha256']);
  assert.ok(Object.hasOwn(producers, checkpoint.kind), 'Unknown checkpoint producer');
  for (const key of ['run_id', 'attempt', 'artifact_id']) assert.ok(positive(checkpoint[key]), 'Invalid checkpoint identity');
  for (const key of ['workflow_ref', 'source_ref']) assert.match(checkpoint[key] ?? '', SHA);
  assert.match(checkpoint.receipt_sha256 ?? '', HASH); assert.match(checkpoint.archive_digest ?? '', DIGEST);
  assert.equal(checkpoint.artifact_name, `reader-${target}-unqualified-checkpoint-${checkpoint.attempt}`);
  return checkpoint;
}

/** A reviewed new tuple is explicit; old tuples never opt in by file-name accident. */
export function validateRequalificationBaseline(target, baseline) {
  assert.equal(baseline.producer_kind, 'desktop-recheck-v1');
  const required = ['os', 'run_id', 'attempt', 'artifact_id', 'artifact_name', 'archive_digest', 'source_ref', 'workflow_ref', 'producer_kind', 'requalification'];
  const optional = ['version', 'profile', 'update_policy', 'qa_source_ref'];
  assert.ok(Object.keys(baseline).every(key => [...required, ...optional].includes(key)), 'Unexpected baseline fields');
  assert.ok(required.every(key => Object.hasOwn(baseline, key)), 'Incomplete reviewed requalification baseline');
  assert.equal(baseline.os, hosts[target]);
  for (const key of ['run_id', 'attempt', 'artifact_id']) assert.ok(positive(baseline[key]));
  for (const key of ['source_ref', 'workflow_ref']) assert.match(baseline[key] ?? '', SHA);
  assert.equal(baseline.artifact_name, `reader-${target}-candidate-${baseline.attempt}`, 'Raw checkpoint is never a qualified candidate');
  assert.match(baseline.archive_digest ?? '', DIGEST);
  if (Object.hasOwn(baseline, 'version')) assert.match(baseline.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  if (Object.hasOwn(baseline, 'profile')) assert.equal(baseline.profile, 'core');
  if (Object.hasOwn(baseline, 'update_policy')) assert.ok(['disabled', target.startsWith('darwin-') ? 'signed-stable-v1' : 'project-authenticated-v1'].includes(baseline.update_policy));
  const record = baseline.requalification;
  closed(record, ['checkpoint', 'qa_source_ref', 'contract_sha256', 'qualification_sha256']);
  validateCheckpoint(target, record.checkpoint);
  assert.notEqual(baseline.run_id, record.checkpoint.run_id, 'Qualification requires a new execution run');
  assert.notEqual(baseline.artifact_id, record.checkpoint.artifact_id, 'Qualification requires a new candidate artifact');
  assert.equal(baseline.source_ref, record.checkpoint.source_ref, 'Qualification cannot relabel the application source');
  assert.match(record.qa_source_ref ?? '', SHA);
  if (Object.hasOwn(baseline, 'qa_source_ref')) assert.equal(baseline.qa_source_ref, record.qa_source_ref);
  assert.match(record.contract_sha256 ?? '', HASH); assert.match(record.qualification_sha256 ?? '', HASH);
  return record;
}

export function verifyOrderedSteps(job, required) {
  assert.equal(job?.status, 'completed'); assert.equal(job.conclusion, 'success');
  assert.ok(Array.isArray(job.steps) && job.steps.length <= 256);
  let prior = 0;
  for (const name of required) {
    const matches = job.steps.filter(step => step.name === name);
    assert.equal(matches.length, 1, 'Required producer step is missing or ambiguous');
    const step = matches[0];
    assert.equal(step.conclusion, 'success'); assert.equal(step.status, 'completed');
    assert.ok(positive(step.number) && step.number > prior, 'Required producer steps are out of order'); prior = step.number;
  }
  assert.ok(job.steps.every(step => !['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure'].includes(step.conclusion)),
    'A failed producer step cannot supply qualification');
  return job;
}

/** Exact original attempt execution; an expired three-day envelope is not needed here. */
export function verifyCheckpointExecution(target, run, jobs, checkpoint) {
  validateCheckpoint(target, checkpoint);
  const producer = producers[checkpoint.kind];
  assert.equal(run.id, checkpoint.run_id); assert.equal(run.run_attempt, checkpoint.attempt);
  assert.equal(run.status, 'completed'); assert.equal(run.repository?.full_name, REPOSITORY);
  assert.equal(run.head_repository?.full_name, REPOSITORY); assert.equal(run.path, producer.workflow);
  assert.equal(run.event, 'workflow_dispatch'); assert.equal(run.head_branch, 'main');
  assert.equal(run.head_sha, checkpoint.workflow_ref);
  assert.ok(Array.isArray(jobs) && jobs.length > 0 && jobs.length <= 400);
  const selected = jobs.filter(job => job.name === `${producer.prefix}${target}`);
  assert.equal(selected.length, 1, 'Ambiguous checkpoint producer job');
  const job = selected[0];
  assert.equal(job.run_id, checkpoint.run_id); assert.equal(job.run_attempt, checkpoint.attempt);
  verifyOrderedSteps(job, producer.steps);
  return checkpoint;
}

/** GET only, exact attempt, full bounded pagination; never reads old encrypted bytes. */
export async function collectCheckpointExecution(checkpoint, get) {
  assert.ok(positive(checkpoint.run_id) && positive(checkpoint.attempt));
  const run = await get(`actions/runs/${checkpoint.run_id}/attempts/${checkpoint.attempt}`);
  const jobs = []; let total;
  for (let page = 1; page <= 4; page++) {
    const current = await get(`actions/runs/${checkpoint.run_id}/attempts/${checkpoint.attempt}/jobs?per_page=100&page=${page}`);
    assert.ok(Number.isSafeInteger(current.total_count) && current.total_count >= 0 && current.total_count <= 400);
    if (total === undefined) total = current.total_count;
    assert.equal(current.total_count, total, 'Checkpoint jobs changed during pagination');
    assert.ok(Array.isArray(current.jobs)); jobs.push(...current.jobs);
    if (jobs.length >= total) {
      assert.equal(jobs.length, total); assert.equal(new Set(jobs.map(job => job.id)).size, jobs.length, 'Duplicate checkpoint job identity');
      return { run, jobs };
    }
    assert.equal(current.jobs.length, 100, 'Incomplete checkpoint job collection');
  }
  throw new Error('Incomplete checkpoint execution');
}
