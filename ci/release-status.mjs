import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const TARGETS = Object.freeze(['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64']);
const SHA = /^[a-f0-9]{40}$/;
const REPOSITORY = 'lwtlab/reader';
const WORKFLOW = '.github/workflows/desktop-candidates.yml';
const CLOUD_WORKFLOW = '.github/workflows/desktop-recheck.yml';
const BUILD = 'Build unsigned candidates without publishing';
const AUDIT = 'Audit final candidate files before upload';
const UPLOAD = 'Upload privacy-checked candidate artifacts only';
const RETAIN = 'Upload encrypted unqualified build checkpoint';
const SEAL = 'Encrypt unqualified build checkpoint';
const commonQa = Object.freeze([
  'Audit packaged source maps', 'Validate isolated packaged service', 'Prepare checksums',
  'Validate persisted speech preferences with missing engines',
  'Validate native text Markdown HTML and EPUB imports',
  'Validate damaged JSON protection and restored files',
  'Validate offline native reading and network restoration',
  'Record immutable application and independent host-test provenance',
]);
const positive = value => Number.isSafeInteger(value) && value > 0;
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const elapsed = item => {
  if (item?.status === 'completed' && item.conclusion === 'skipped') return 0;
  const start = date(item.started_at), end = date(item.completed_at);
  return start !== null && end !== null && end >= start ? end - start : null;
};
function stepState(step) {
  if (!step) return 'NOT_RUN';
  if (step.status !== 'completed') return step.status === 'in_progress' ? 'RUNNING' : 'NOT_RUN';
  if (step.conclusion === 'success') return 'PASS';
  if (step.conclusion === 'skipped') return 'SKIPPED';
  if (['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(step.conclusion)) return 'FAIL';
  return 'INCOMPLETE';
}
function stateOf(items) {
  if (!items.length) return 'NOT_RUN';
  const states = items.map(stepState);
  if (states.includes('FAIL')) return 'FAIL';
  if (states.includes('INCOMPLETE')) return 'INCOMPLETE';
  if (states.includes('RUNNING')) return 'RUNNING';
  if (states.includes('NOT_RUN')) return 'NOT_RUN';
  if (states.every(state => state === 'SKIPPED')) return 'SKIPPED';
  if (states.includes('SKIPPED')) return 'INCOMPLETE';
  return 'PASS';
}
function stage(steps, names) {
  const selected = names.map(name => steps.find(step => step.name === name));
  return { status: stateOf(selected), durationMs: selected.every(item => item && elapsed(item) !== null)
    ? selected.reduce((sum, item) => sum + elapsed(item), 0) : null };
}
function qaNames(target) {
  const linux = target === 'linux-x64', windows = target === 'win32-x64';
  return [...commonQa,
    linux ? 'Validate Linux desktop window' : 'Validate installed desktop window',
    linux ? 'Validate actual Linux installer lifecycle' : 'Validate actual installer lifecycle',
    ...(linux ? ['Validate Linux single-file runtime'] : windows ? ['Validate Windows single-file runtime'] : []),
    `Validate permission denial and bounded-volume exhaustion${windows ? ' on Windows' : ''}`,
    `Validate library volume exhaustion and same-process recovery${windows ? ' on Windows' : ''}`,
    `Validate denied reads and retained data recovery${windows ? ' on Windows' : ''}`,
  ];
}
function validateJob(job, run) {
  assert(positive(job.id) && job.run_id === run.id && job.run_attempt === run.run_attempt, 'Job attempt binding mismatch');
  assert(Array.isArray(job.steps) && job.steps.length <= 256, 'Job step bound exceeded');
  const numbers = new Set(), names = new Set();
  for (const step of job.steps) {
    assert(positive(step.number) && !numbers.has(step.number), 'Duplicate or invalid step number');
    assert(typeof step.name === 'string' && step.name.length <= 256 && !names.has(step.name), 'Duplicate or invalid step name');
    numbers.add(step.number); names.add(step.name);
  }
}
function artifactsFor(target, run, jobs, artifacts, now) {
  const names = new Map([
    [`reader-${target}-candidate`, 'qualified-candidate'],
    [`reader-${target}-candidate-${run.run_attempt}`, 'qualified-candidate'],
    [`reader-${target}-encrypted-log`, 'encrypted-diagnostics'],
    [`reader-${target}-unqualified-checkpoint`, 'encrypted-unqualified'],
    [`reader-${target}-unqualified-checkpoint-${run.run_attempt}`, 'encrypted-unqualified'],
    [`reader-${target}-recheck-log-${run.run_attempt}`, 'encrypted-diagnostics'],
  ]);
  return artifacts.filter(item => names.has(item.name)).map(item => {
    assert(positive(item.id) && item.workflow_run?.id === run.id && item.workflow_run?.head_sha === run.head_sha,
      'Artifact producer binding mismatch');
    assert(typeof item.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(item.digest), 'Artifact digest unavailable');
    assert(Number.isSafeInteger(item.size_in_bytes) && item.size_in_bytes > 0, 'Invalid artifact size');
    const created = date(item.created_at), expires = date(item.expires_at);
    assert(created !== null && expires !== null && expires > created, 'Artifact retention metadata unavailable');
    // Actions' run-wide artifact API has no attempt field. Creation in this exact
    // attempt's job interval is necessary, but is not proof of the artifact bytes.
    const producer = jobs.find(job => job.name === target || job.name === `compile-${target}`);
    const start = date(producer?.started_at), end = date(producer?.completed_at);
    const attemptBound = start !== null && end !== null && created >= start && created <= end;
    return { id: item.id, kind: names.get(item.name), sha256: item.digest.slice(7), bytes: item.size_in_bytes,
      availability: item.expired === false && expires > now ? 'AVAILABLE' : 'EXPIRED',
      attemptBinding: attemptBound ? 'TIME_WINDOW_ONLY' : 'UNPROVEN',
      expiresAt: new Date(expires).toISOString(), qualification: 'NOT_VERIFIED' };
  }).sort((a, b) => a.id - b.id);
}

/** Read-only projection of original Actions metadata; never parses private stdout. */
export function releaseStatus(snapshot, { now = Date.now() } = {}) {
  const { run, jobs: jobPage, artifacts: artifactPage, binding } = snapshot;
  assert(positive(run?.id) && positive(run.run_attempt) && SHA.test(run.head_sha), 'Invalid run identity');
  assert(run.repository?.full_name === REPOSITORY && run.head_repository?.full_name === REPOSITORY,
    'Unexpected repository');
  assert([WORKFLOW, CLOUD_WORKFLOW].includes(run.path) && (run.event === 'workflow_dispatch' || (run.path === CLOUD_WORKFLOW && run.event === 'workflow_run')), 'Unexpected producer workflow');
  assert(Array.isArray(jobPage?.jobs) && jobPage.total_count === jobPage.jobs.length && jobPage.total_count <= 400,
    'Incomplete or oversized job collection');
  assert(Array.isArray(artifactPage?.artifacts) && artifactPage.total_count === artifactPage.artifacts.length
    && artifactPage.total_count <= 500, 'Incomplete or oversized artifact collection');
  assert(Number.isSafeInteger(now) && now > 0);
  for (const job of jobPage.jobs) validateJob(job, run);
  assert(new Set(jobPage.jobs.map(job => job.id)).size === jobPage.jobs.length, 'Duplicate job identity');
  assert(new Set(artifactPage.artifacts.map(item => item.id)).size === artifactPage.artifacts.length, 'Duplicate artifact identity');
  let source = { application: null, qa: null, binding: 'NOT_PROVIDED' };
  if (binding) {
    assert.deepEqual(Object.keys(binding).sort(), ['applicationSourceRef', 'qaSourceRef']);
    assert(SHA.test(binding.applicationSourceRef) && SHA.test(binding.qaSourceRef));
    source = { application: binding.applicationSourceRef, qa: binding.qaSourceRef, binding: 'CALLER_DECLARED' };
  }
  const phase = run.path === CLOUD_WORKFLOW ? 'cloud-qa' : jobPage.jobs.some(j => j.name.startsWith('compile-')) ? 'compilation' : 'legacy-combined';
  const targets = TARGETS.map(target => {
    const matches = jobPage.jobs.filter(job => job.name === (phase === 'compilation' ? `compile-${target}` : target));
    assert(matches.length <= 1, 'Ambiguous platform jobs');
    const job = matches[0], steps = job?.steps ?? [];
    const stages = {
      compilation: stage(steps, [BUILD]),
      qa: stage(steps, phase === 'cloud-qa' ? ['Verify checkpoint identity and encrypted archive', 'Restore encrypted checkpoint without retaining its key', 'Execute complete native QA without compilation'] : qaNames(target)),
      upgrade: stage(steps, [target === 'linux-x64'
        ? 'Verify actual Linux installer version upgrade' : 'Verify actual installer version upgrade']),
      privacy: stage(steps, [AUDIT]),
      upload: stage(steps, [UPLOAD]),
      unqualifiedRetention: stage(steps, [SEAL, RETAIN]),
    };
    const gates = phase === 'compilation' ? ['compilation', 'unqualifiedRetention'] : phase === 'cloud-qa' ? ['qa', 'privacy', 'upload'] : ['compilation', 'qa', 'privacy', 'upload'];
    const build = steps.find(step => step.name === BUILD), audit = steps.find(step => step.name === AUDIT),
      upload = steps.find(step => step.name === UPLOAD);
    const legacyOrdered = build && audit && upload && build.number < audit.number && audit.number < upload.number
      && qaNames(target).every(name => { const step = steps.find(item => item.name === name);
        return step && step.number > build.number && step.number < audit.number; });
    const execute = steps.find(s => s.name === 'Execute complete native QA without compilation');
    const seal = steps.find(s => s.name === SEAL), retain = steps.find(s => s.name === RETAIN);
    const ordered = phase === 'legacy-combined' ? legacyOrdered : phase === 'compilation'
      ? build && seal && retain && build.number < seal.number && seal.number < retain.number
      : execute && audit && upload && execute.number < audit.number && audit.number < upload.number;
    const jobStatus = stepState(job);
    let status = jobStatus;
    if (status === 'PASS' && (!ordered || !gates.every(key => stages[key].status === 'PASS')
      || steps.some(step => stepState(step) === 'FAIL'))) status = 'INCOMPLETE';
    const failureStages = Object.entries(stages).filter(([, value]) => value.status === 'FAIL').map(([name]) => name);
    const prepare = steps.filter(step => build && step.number < build.number);
    const preparationMs = prepare.length && prepare.every(item => elapsed(item) !== null)
      ? prepare.reduce((sum, item) => sum + elapsed(item), 0) : null;
    return { target, jobId: job?.id ?? null, status, durationMs: job ? elapsed(job) : null,
      preparationMs, stages, failureStages, longestStages: [
        { stage: 'preparation', durationMs: preparationMs },
        ...Object.entries(stages).filter(([name]) => name !== 'upgrade').map(([name, value]) => ({ stage: name, durationMs: value.durationMs })),
      ].filter(item => item.durationMs !== null).sort((a, b) => b.durationMs - a.durationMs).slice(0, 3), artifacts: artifactsFor(target, run, jobPage.jobs, artifactPage.artifacts, now) };
  });
  const workflowStatus = stepState(run);
  return { schemaVersion: 1, kind: 'reader-desktop-release-status',
    repository: REPOSITORY, workflow: run.path, phase, workflowOrigin: run.head_branch === 'main' ? 'MAIN' : 'NON_MAIN', workflowSha: run.head_sha, run: run.id, attempt: run.run_attempt,
    workflowStatus, source, targets,
    qualification: 'METADATA_ONLY',
    boundaries: { platformSigning: 'NOT_ASSESSED', actualUpdate: 'NOT_ASSESSED', payloadBytes: 'NOT_VERIFIED' } };
}

export function releaseStatusMarkdown(report) {
  const rows = report.targets.map(item => `| ${item.target} | ${item.status} | ${item.stages.compilation.status} | ${item.stages.qa.status} | ${item.stages.privacy.status} | ${item.stages.upload.status} | ${item.stages.unqualifiedRetention.status} |`);
  const minutes = value => value === null ? 'unknown' : `${(value / 60000).toFixed(2)} min`;
  const timings = report.targets.filter(item => item.jobId !== null).map(item => `| ${item.target} | ${minutes(item.preparationMs)} | ${minutes(item.stages.compilation.durationMs)} | ${minutes(item.stages.qa.durationMs)} | ${minutes(item.stages.privacy.durationMs)} |`);
  return `Reader desktop run ${report.run}, attempt ${report.attempt}: ${report.workflowStatus}\n\n`
    + `Workflow: \`${report.workflowSha}\`\n\n`
    + '| Target | Job | Compile | QA | Privacy | Candidate upload | Encrypted unqualified retention |\n'
    + '| --- | --- | --- | --- | --- | --- | --- |\n' + rows.join('\n') + '\n\n'
    + '| Measured target | Preparation | Compile | QA | Final privacy |\n'
    + '| --- | --- | --- | --- | --- |\n' + timings.join('\n') + '\n\n'
    + 'Durations sum completed step intervals, not a promised rerun saving. Unknown durations remain unknown.\n\n'
    + 'Actions metadata only; source declarations, artifact bytes, platform signatures and actual update acceptance remain separate evidence. SKIPPED, NOT_RUN and INCOMPLETE are not passes. A failed job remains FAIL even when compilation or product checks passed.\n';
}

async function getJson(endpoint, token, fetchMetadata = fetch) {
  // Fixed GitHub host/GET endpoints only; never follow artifact download URLs.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetchMetadata(`https://api.github.com/repos/${REPOSITORY}/${endpoint}`, {
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
          ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(30_000), redirect: 'error',
      });
      assert(response.ok, `Actions metadata GET failed (${response.status})`);
      let bytes = 0; const chunks = [];
      for await (const chunk of response.body) {
        bytes += chunk.length; assert(bytes <= 8 * 1024 * 1024, 'Actions metadata response bound exceeded'); chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch { if (attempt === 2) throw new Error('Unable to read bounded Actions metadata'); }
  }
}
export async function collectReleaseSnapshot(runId, attempt, { token = process.env.GITHUB_TOKEN, fetchMetadata = fetch } = {}) {
  assert(positive(runId) && (attempt === undefined || positive(attempt)));
  const run = await getJson(`actions/runs/${runId}${attempt ? `/attempts/${attempt}` : ''}`, token, fetchMetadata);
  assert(run.id === runId && (!attempt || run.run_attempt === attempt), 'Run attempt changed');
  async function pages(endpoint, key, limit) {
    const items = []; let total;
    for (let page = 1; page <= Math.ceil(limit / 100); page++) {
      const result = await getJson(`${endpoint}?per_page=100&page=${page}`, token, fetchMetadata);
      assert(Number.isSafeInteger(result.total_count) && result.total_count <= limit, 'Actions collection bound exceeded');
      if (total === undefined) total = result.total_count;
      assert(result.total_count === total && Array.isArray(result[key]), 'Actions collection changed during read');
      items.push(...result[key]);
      if (items.length >= total) { assert(items.length === total); return { total_count: total, [key]: items }; }
      assert(result[key].length === 100, 'Actions pagination incomplete');
    }
    throw new Error('Actions collection incomplete');
  }
  const [jobs, artifacts] = await Promise.all([
    pages(`actions/runs/${runId}/attempts/${run.run_attempt}/jobs`, 'jobs', 400),
    pages(`actions/runs/${runId}/artifacts`, 'artifacts', 500),
  ]);
  return { run, jobs, artifacts };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { run: { type: 'string' }, attempt: { type: 'string' },
      input: { type: 'string' }, output: { type: 'string' }, 'source-ref': { type: 'string' }, 'qa-source-ref': { type: 'string' } } });
    assert(values.output && Boolean(values.input) !== Boolean(values.run), 'Choose --input or --run and a new --output directory');
    let snapshot;
    if (values.input) {
      const bytes = readFileSync(values.input); assert(bytes.length <= 24 * 1024 * 1024, 'Snapshot bound exceeded');
      snapshot = JSON.parse(bytes);
    } else snapshot = await collectReleaseSnapshot(Number(values.run), values.attempt ? Number(values.attempt) : undefined);
    if (values['source-ref']) snapshot.binding = { applicationSourceRef: values['source-ref'],
      qaSourceRef: values['qa-source-ref'] || values['source-ref'] };
    else assert(!values['qa-source-ref'], '--qa-source-ref needs --source-ref');
    const report = releaseStatus(snapshot);
    mkdirSync(values.output, { mode: 0o700 });
    writeFileSync(path.join(values.output, 'status.json'), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    writeFileSync(path.join(values.output, 'status.md'), releaseStatusMarkdown(report), { flag: 'wx', mode: 0o600 });
    console.log(`Release metadata: ${report.workflowStatus}; ${report.targets.filter(item => item.status === 'PASS').length} platform jobs passed; ${report.targets.filter(item => item.status === 'FAIL').length} failed.`);
  } catch { console.error('Release status unavailable: invalid, incomplete or inaccessible Actions metadata.'); process.exitCode = 1; }
}
