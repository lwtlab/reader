import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { baselines, verifyBaseline } from './verify-portable-baseline.mjs';
import { REQUALIFICATION_STEPS } from './requalification-contract.mjs';

const upgradeBaselines = JSON.parse(readFileSync(new URL('./upgrade-baselines.json', import.meta.url), 'utf8'));
const offlineBaselines = JSON.parse(readFileSync(new URL('./offline-baselines.json', import.meta.url), 'utf8'));
const coreBaselines = JSON.parse(readFileSync(new URL('./core-baselines.json', import.meta.url), 'utf8'));
const macosSigningBaselines = JSON.parse(readFileSync(new URL('./macos-signing-baselines.json', import.meta.url), 'utf8'));
const profileStorageBaselines = JSON.parse(readFileSync(new URL('./profile-storage-baselines.json', import.meta.url), 'utf8'));
for (const [kind, approved] of [['portable', baselines], ['upgrade', upgradeBaselines], ['core', coreBaselines], ['offline', offlineBaselines], ['profile-storage', profileStorageBaselines], ['macos-signing', macosSigningBaselines]])
for (const target of Object.keys(approved)) {
  test(`${kind} ${target}: rejects foreign, failed, expired or changed artifacts`, () => {
    const baseline = approved[target];
    const valid = {
      run: { id: baseline.run_id, status: 'completed', repository: { full_name: 'lwtlab/reader' }, head_repository: { full_name: 'lwtlab/reader' }, path: '.github/workflows/desktop-candidates.yml', event: 'workflow_dispatch', head_branch: 'main', head_sha: baseline.workflow_ref },
      artifact: { id: baseline.artifact_id, name: baseline.artifact_name, workflow_run: { id: baseline.run_id, head_sha: baseline.workflow_ref }, digest: baseline.archive_digest, expired: false },
      jobs: [{ name: target, conclusion: 'success', steps: [{ name: 'Upload verified candidate artifacts only', conclusion: 'success' }] }],
    };
    if (baseline.producer_kind === 'desktop-recheck-v1') {
      // The live reviewed table can contain both historical producers and new
      // cloud qualifications. Give each its actual producer contract rather
      // than pretending that a requalified tuple came from compilation.
      const checkpoint = baseline.requalification.checkpoint;
      const steps = names => names.map((name, i) => ({ name, number: i + 1, status: 'completed', conclusion: 'success' }));
      valid.run.path = '.github/workflows/desktop-recheck.yml';
      valid.run.event = 'workflow_run';
      valid.run.run_attempt = baseline.attempt;
      Object.assign(valid.jobs[0], { run_id: baseline.run_id, run_attempt: baseline.attempt, status: 'completed', steps: steps(REQUALIFICATION_STEPS) });
      const imported = checkpoint.kind === 'imported-qualified';
      valid.origin = {
        run: { ...valid.run, id: checkpoint.run_id, run_attempt: checkpoint.attempt, event: 'workflow_dispatch', path: `.github/workflows/${imported ? 'desktop-checkpoint-import' : 'desktop-candidates'}.yml`, head_sha: checkpoint.workflow_ref },
        jobs: [{ name: `${imported ? 'import-' : 'compile-'}${target}`, run_id: checkpoint.run_id, run_attempt: checkpoint.attempt, status: 'completed', conclusion: 'success', steps: steps(imported
          ? ['Verify original qualified producer', 'Encrypt imported qualified checkpoint', 'Upload encrypted unqualified build checkpoint']
          : ['Build unsigned candidates without publishing', 'Prepare checksums', 'Encrypt unqualified build checkpoint', 'Upload encrypted unqualified build checkpoint']) }],
      };
    }
    const invoke = item => verifyBaseline(target, item.run, item.artifact, item.jobs, approved, item.origin);
    assert.equal(invoke(valid), baseline);
    for (const mutate of [
      item => { item.run.head_repository.full_name = 'foreign/fork'; },
      item => { item.run.path = '.github/workflows/other.yml'; },
      item => { item.run.head_sha = '0'.repeat(40); },
      item => { item.jobs[0].conclusion = 'failure'; },
      item => { item.jobs[0].steps[0].conclusion = 'skipped'; },
      item => { item.artifact.id++; },
      item => { item.artifact.workflow_run.id++; },
      item => { item.artifact.expired = true; },
      item => { item.artifact.digest = 'sha256:' + '0'.repeat(64); },
    ]) {
      const changed = structuredClone(valid); mutate(changed); assert.throws(() => invoke(changed));
    }
    if (valid.origin) for (const mutate of [
      item => { delete item.origin; },
      item => { item.run.run_attempt++; },
      item => { item.origin.run.id++; },
      item => { item.origin.run.run_attempt++; },
      item => { item.origin.jobs[0].steps.at(-1).conclusion = 'skipped'; },
      item => { item.jobs[0].steps.find(step => step.name === 'Audit final candidate files before upload').conclusion = 'failure'; },
    ]) {
      const changed = structuredClone(valid); mutate(changed); assert.throws(() => invoke(changed));
    }
  });
}

function legacyAuditedProducerFixture() {
  // Historical reviewed native tuples remain valid after compilation and QA move
  // into separate workflows; do not infer old producer gates from today's YAML.
  const uploads = ['Upload privacy-checked candidate artifacts only'];
  const auditName = 'Audit final candidate files before upload';
  const target = 'darwin-arm64';
  const baseline = { run_id: 101, artifact_id: 202, artifact_name: 'reader-darwin-arm64-candidate', archive_digest: 'sha256:' + '1'.repeat(64), source_ref: '2'.repeat(40), workflow_ref: '3'.repeat(40) };
  const fixture = {
    run: { id: baseline.run_id, status: 'completed', repository: { full_name: 'lwtlab/reader' }, head_repository: { full_name: 'lwtlab/reader' }, path: '.github/workflows/desktop-candidates.yml', event: 'workflow_dispatch', head_branch: 'main', head_sha: baseline.workflow_ref },
    artifact: { id: baseline.artifact_id, name: baseline.artifact_name, workflow_run: { id: baseline.run_id, head_sha: baseline.workflow_ref }, digest: baseline.archive_digest, expired: false },
    jobs: [{ name: target, conclusion: 'success', steps: [{ name: auditName, conclusion: 'success', number: 1 }, { name: uploads[0], conclusion: 'success', number: 2 }] }],
  };
  return { fixture, invoke: value => verifyBaseline(target, value.run, value.artifact, value.jobs, { [target]: baseline }) };
}

test('historical audited native uploads still require their original successful final audit', () => {
  const { fixture, invoke } = legacyAuditedProducerFixture();
  assert.ok(invoke(fixture));
  for (const mutate of [
    value => { value.jobs[0].steps[0].conclusion = 'failure'; },
    value => { value.jobs[0].steps[0].conclusion = 'skipped'; },
    value => { value.jobs[0].steps[0].name = 'Other audit'; },
    value => { delete value.jobs[0].steps[0].number; },
    value => { value.jobs[0].steps[1].conclusion = 'failure'; },
    value => { value.jobs[0].steps[1].conclusion = 'skipped'; },
    value => { delete value.jobs[0].steps[1].number; },
    value => { value.jobs[0].steps[0].number = 3; },
    value => { value.jobs[0].steps[1].conclusion = 'failure'; value.jobs[0].steps.push({ name: 'Upload verified candidate artifacts only', conclusion: 'success', number: 3 }); },
    value => { value.run.head_branch = 'review-branch'; },
    value => { value.artifact.expired = true; },
  ]) {
    const changed = structuredClone(fixture); mutate(changed); assert.throws(() => invoke(changed));
  }
});
