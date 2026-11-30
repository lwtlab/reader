import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectReleaseSnapshot, releaseStatus, releaseStatusMarkdown, TARGETS } from './release-status.mjs';

const start = '2026-11-30T00:00:00Z', end = '2026-11-30T01:00:00Z';
const now = Date.parse('2026-11-30T02:00:00Z');
function fixture(target = 'win32-x64') {
  const windows = target === 'win32-x64', linux = target === 'linux-x64';
  const names = [
    'Checkout private source read-only', 'Build unsigned candidates without publishing',
    'Prepare checksums', 'Encrypt unqualified build checkpoint', 'Upload encrypted unqualified build checkpoint',
    'Audit packaged source maps', 'Validate isolated packaged service',
    linux ? 'Validate Linux desktop window' : 'Validate installed desktop window',
    linux ? 'Validate actual Linux installer lifecycle' : 'Validate actual installer lifecycle',
    ...(linux ? ['Validate Linux single-file runtime'] : windows ? ['Validate Windows single-file runtime'] : []),
    linux ? 'Verify actual Linux installer version upgrade' : 'Verify actual installer version upgrade',
    'Validate persisted speech preferences with missing engines',
    `Validate permission denial and bounded-volume exhaustion${windows ? ' on Windows' : ''}`,
    `Validate library volume exhaustion and same-process recovery${windows ? ' on Windows' : ''}`,
    `Validate denied reads and retained data recovery${windows ? ' on Windows' : ''}`,
    'Validate native text Markdown HTML and EPUB imports',
    'Validate damaged JSON protection and restored files',
    'Validate offline native reading and network restoration',
    'Record immutable application and independent host-test provenance',
    'Audit final candidate files before upload', 'Upload privacy-checked candidate artifacts only',
  ];
  const run = { id: 100, run_attempt: 2, status: 'completed', conclusion: 'success',
    repository: { full_name: 'lwtlab/reader' }, head_repository: { full_name: 'lwtlab/reader' },
    head_sha: 'a'.repeat(40), path: '.github/workflows/desktop-candidates.yml',
    event: 'workflow_dispatch', head_branch: 'main', display_title: 'synthetic-no-source-inference' };
  const job = { id: 200, run_id: 100, run_attempt: 2, name: target,
    status: 'completed', conclusion: 'success', started_at: start, completed_at: end,
    steps: names.map((name, index) => ({ name, number: index + 1, status: 'completed', conclusion: 'success',
      started_at: '2026-11-30T00:00:00Z', completed_at: '2026-11-30T00:00:01Z' })) };
  return { run, jobs: { total_count: 1, jobs: [job] }, artifacts: { total_count: 0, artifacts: [] } };
}
function artifact(snapshot, name = 'reader-win32-x64-unqualified-checkpoint') {
  snapshot.artifacts.artifacts.push({ id: 300, name, size_in_bytes: 1000, digest: `sha256:${'b'.repeat(64)}`,
    expired: false, created_at: '2026-11-30T00:30:00Z', expires_at: '2026-12-03T00:30:00Z',
    workflow_run: { id: 100, head_sha: 'a'.repeat(40) } });
  snapshot.artifacts.total_count++;
  return snapshot.artifacts.artifacts.at(-1);
}
function step(snapshot, name) { return snapshot.jobs.jobs[0].steps.find(item => item.name === name); }

for (const target of TARGETS) test(`${target}: exact host gates and durations, missing targets never pass`, () => {
  const report = releaseStatus(fixture(target), { now });
  assert.equal(report.workflowStatus, 'PASS');
  const selected = report.targets.find(item => item.target === target);
  assert.equal(selected.status, 'PASS');
  assert.equal(selected.stages.compilation.durationMs, 1000);
  assert.equal(selected.durationMs, 60 * 60 * 1000);
  assert.equal(selected.preparationMs, 1000);
  assert.equal(selected.stages.unqualifiedRetention.status, 'PASS');
  assert(report.targets.filter(item => item.target !== target).every(item => item.status === 'NOT_RUN'));
  assert.equal(report.source.binding, 'NOT_PROVIDED');
  assert.equal(report.qualification, 'METADATA_ONLY');
});

test('the production post-product cleanup failure preserves FAIL and successful compilation', () => {
  const snapshot = fixture();
  snapshot.run.conclusion = 'failure'; snapshot.jobs.jobs[0].conclusion = 'failure';
  step(snapshot, 'Validate Windows single-file runtime').conclusion = 'failure';
  for (const item of snapshot.jobs.jobs[0].steps) if (item.number > step(snapshot, 'Validate Windows single-file runtime').number) item.conclusion = 'skipped';
  artifact(snapshot);
  const report = releaseStatus(snapshot, { now }), selected = report.targets[2];
  assert.equal(selected.status, 'FAIL'); assert.equal(selected.stages.compilation.status, 'PASS');
  assert.equal(selected.stages.qa.status, 'FAIL'); assert.equal(selected.stages.upload.status, 'SKIPPED');
  assert.equal(selected.stages.unqualifiedRetention.status, 'PASS');
  assert.equal(selected.artifacts[0].kind, 'encrypted-unqualified');
  assert.equal(selected.artifacts[0].qualification, 'NOT_VERIFIED');
  assert.equal(report.workflowStatus, 'FAIL');
});

test('success platform job in an overall failed four-target run retains its own scope', () => {
  const snapshot = fixture('linux-x64'); snapshot.run.conclusion = 'failure';
  const report = releaseStatus(snapshot, { now });
  assert.equal(report.workflowStatus, 'FAIL'); assert.equal(report.targets[3].status, 'PASS');
});

test('a green job missing a gate, bypassing privacy ordering or swallowing an error is incomplete', () => {
  for (const mutate of [
    snapshot => { step(snapshot, 'Audit final candidate files before upload').conclusion = 'skipped'; },
    snapshot => { step(snapshot, 'Upload privacy-checked candidate artifacts only').number = 999;
      step(snapshot, 'Audit final candidate files before upload').number = 1000; },
    snapshot => { step(snapshot, 'Verify actual installer version upgrade').conclusion = 'failure'; },
    snapshot => { snapshot.jobs.jobs[0].steps = snapshot.jobs.jobs[0].steps.filter(item => item.name !== 'Validate offline native reading and network restoration'); },
  ]) { const snapshot = fixture(); mutate(snapshot); assert.equal(releaseStatus(snapshot, { now }).targets[2].status, 'INCOMPLETE'); }
});

test('intentional upgrade skip stays distinct from absent or unexecuted checks', () => {
  const snapshot = fixture(); step(snapshot, 'Verify actual installer version upgrade').conclusion = 'skipped';
  const selected = releaseStatus(snapshot, { now }).targets[2];
  assert.equal(selected.status, 'PASS'); assert.equal(selected.stages.upgrade.status, 'SKIPPED');
  snapshot.jobs.jobs[0].steps = snapshot.jobs.jobs[0].steps.filter(item => item.name !== 'Verify actual installer version upgrade');
  assert.equal(releaseStatus(snapshot, { now }).targets[2].stages.upgrade.status, 'NOT_RUN');
});

test('metadata API never proves artifact bytes or exact rerun attempt', () => {
  const snapshot = fixture(); const retained = artifact(snapshot);
  let reported = releaseStatus(snapshot, { now }).targets[2].artifacts[0];
  assert.equal(reported.availability, 'AVAILABLE'); assert.equal(reported.attemptBinding, 'TIME_WINDOW_ONLY');
  retained.created_at = '2026-11-29T00:30:00Z';
  reported = releaseStatus(snapshot, { now }).targets[2].artifacts[0];
  assert.equal(reported.attemptBinding, 'UNPROVEN');
  retained.expired = true;
  assert.equal(releaseStatus(snapshot, { now }).targets[2].artifacts[0].availability, 'EXPIRED');
});

test('current in-progress run and summary job never manufacture all-target success', () => {
  const snapshot = fixture(); snapshot.run.status = 'in_progress'; snapshot.run.conclusion = null;
  snapshot.jobs.jobs.push({ id: 201, run_id: 100, run_attempt: 2, name: 'release-summary', status: 'in_progress', conclusion: null, steps: [] });
  snapshot.jobs.total_count++;
  const report = releaseStatus(snapshot, { now });
  assert.equal(report.workflowStatus, 'RUNNING'); assert.equal(report.targets[2].status, 'PASS');
  assert.equal(report.targets.filter(item => item.status === 'PASS').length, 1);
});

test('malformed, cross-source, cross-attempt and incomplete collection snapshots fail closed', () => {
  for (const mutate of [
    snapshot => snapshot.run.repository.full_name = 'other/repo',
    snapshot => snapshot.run.path = '.github/workflows/other.yml',
    snapshot => snapshot.jobs.jobs[0].run_attempt = 1,
    snapshot => snapshot.jobs.jobs[0].run_id = 101,
    snapshot => snapshot.jobs.total_count = 2,
    snapshot => snapshot.jobs.jobs[0].steps.push({ ...snapshot.jobs.jobs[0].steps[0] }),
    snapshot => { snapshot.jobs.jobs.push({ ...snapshot.jobs.jobs[0], id: 202 }); snapshot.jobs.total_count++; },
    snapshot => artifact(snapshot).workflow_run.head_sha = 'c'.repeat(40),
    snapshot => artifact(snapshot).digest = null,
    snapshot => snapshot.binding = { applicationSourceRef: 'bad', qaSourceRef: 'b'.repeat(40) },
  ]) { const snapshot = fixture(); mutate(snapshot); assert.throws(() => releaseStatus(snapshot, { now })); }
});

test('raw source content, title, paths, log text and signed URLs never enter bounded projections', () => {
  const snapshot = fixture(), privateText = 'synthetic-private-path-and-query-do-not-publish';
  snapshot.run.display_title = privateText;
  snapshot.jobs.jobs[0].html_url = `https://example.test/?${privateText}`;
  snapshot.jobs.jobs[0].output = { summary: privateText };
  snapshot.binding = { applicationSourceRef: 'b'.repeat(40), qaSourceRef: 'c'.repeat(40) };
  const report = releaseStatus(snapshot, { now });
  assert.equal(report.source.binding, 'CALLER_DECLARED');
  assert(!JSON.stringify(report).includes(privateText));
  assert(!releaseStatusMarkdown(report).includes(privateText));
  assert.match(releaseStatusMarkdown(report), /metadata only/);
});

test('offline CLI creates private bounded outputs and refuses overwriting an earlier report', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'release-status-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = path.join(root, 'snapshot.json'), output = path.join(root, 'report');
  writeFileSync(input, JSON.stringify(fixture()));
  const args = ['ci/release-status.mjs', '--input', input, '--output', output];
  const first = execFileSync(process.execPath, args, { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  assert.match(first, /1 platform jobs passed/);
  assert.equal(JSON.parse(readFileSync(path.join(output, 'status.json'))).attempt, 2);
  assert.equal(spawnSync(process.execPath, args, { cwd: new URL('..', import.meta.url) }).status, 1);
});


test('online collector requests exact attempt jobs, never downloads artifact bytes and bounds GET retries', async () => {
  const snapshot = fixture(), endpoints = [];
  let interrupted = false;
  const fetchMetadata = async (url, options) => {
    endpoints.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, undefined);
    if (url.endsWith('/actions/runs/100/attempts/2')) return Response.json(snapshot.run);
    if (url.endsWith('/attempts/2/jobs?per_page=100&page=1')) {
      if (!interrupted) { interrupted = true; throw new Error('synthetic transport interruption'); }
      return Response.json(snapshot.jobs);
    }
    if (url.endsWith('/artifacts?per_page=100&page=1')) return Response.json(snapshot.artifacts);
    throw new Error('Unexpected read');
  };
  const collected = await collectReleaseSnapshot(100, 2, { fetchMetadata, token: 'synthetic-token' });
  assert.deepEqual(collected, snapshot);
  assert.equal(endpoints.length, 4);
  assert(endpoints.every(endpoint => endpoint.startsWith('https://api.github.com/repos/lwtlab/reader/actions/')));
  assert(!endpoints.some(endpoint => endpoint.endsWith('/zip')));
});

test('online attempt mismatch and partial pagination cannot become qualified reports', async () => {
  const snapshot = fixture();
  await assert.rejects(() => collectReleaseSnapshot(100, 1, { fetchMetadata: async () => Response.json(snapshot.run) }), /attempt changed/);
  const fetchMetadata = async url => {
    if (url.endsWith('/actions/runs/100')) return Response.json(snapshot.run);
    if (url.includes('/jobs?')) return Response.json({ total_count: 2, jobs: snapshot.jobs.jobs });
    if (url.includes('/artifacts?')) return Response.json(snapshot.artifacts);
    throw new Error('Unexpected read');
  };
  await assert.rejects(() => collectReleaseSnapshot(100, undefined, { fetchMetadata }), /pagination incomplete/);
});

test('automatic terminal report uses trusted main tooling with read-only metadata permissions', () => {
  const workflow = readFileSync(new URL('../.github/workflows/desktop-status.yml', import.meta.url), 'utf8');
  assert.match(workflow, /workflows: \[Desktop candidate packages, Desktop candidate compilation, Desktop candidate cloud QA\]/);
  assert.match(workflow, /types: \[completed\]/);
  assert.match(workflow, /branches: \[main\]/);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /actions: read/);
  assert.match(workflow, /ref: main/);
  assert.match(workflow, /--run "\$SOURCE_RUN" --attempt "\$SOURCE_ATTEMPT"/);
  assert.match(workflow, /retention-days: 7/);
  assert.doesNotMatch(workflow, /secrets\.|PRIVATE_SOURCE|pull_request_target|: write|workflow_run\.head_sha/);
});

test('compilation and cloud QA remain distinct terminal phases and bind attempt artifact names', () => {
  const compile = fixture(); compile.jobs.jobs[0].name = 'compile-win32-x64';
  compile.jobs.jobs[0].steps = compile.jobs.jobs[0].steps.filter(s => s.number <= 5);
  artifact(compile, 'reader-win32-x64-unqualified-checkpoint-2');
  const a = releaseStatus(compile, { now });
  assert.equal(a.phase, 'compilation'); assert.equal(a.targets[2].status, 'PASS');
  assert.equal(a.targets[2].stages.upload.status, 'NOT_RUN');
  assert.equal(a.targets[2].artifacts[0].kind, 'encrypted-unqualified');
  const qa = fixture(); qa.run.path = '.github/workflows/desktop-recheck.yml'; qa.run.event = 'workflow_run';
  const names = ['Verify checkpoint identity and encrypted archive', 'Restore encrypted checkpoint without retaining its key',
    'Execute complete native QA without compilation', 'Audit final candidate files before upload', 'Upload privacy-checked candidate artifacts only'];
  qa.jobs.jobs[0].steps = names.map((name, i) => ({ name, number: i + 1, status: 'completed', conclusion: 'success', started_at: start, completed_at: end }));
  artifact(qa, 'reader-win32-x64-candidate-2');
  const b = releaseStatus(qa, { now });
  assert.equal(b.phase, 'cloud-qa'); assert.equal(b.targets[2].status, 'PASS');
  assert.equal(b.targets[2].stages.compilation.status, 'NOT_RUN');
  assert.equal(b.targets[2].artifacts[0].qualification, 'NOT_VERIFIED');
  qa.jobs.jobs[0].steps[1].conclusion = 'skipped';
  assert.equal(releaseStatus(qa, { now }).targets[2].status, 'INCOMPLETE');
});
