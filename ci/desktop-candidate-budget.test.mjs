import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/desktop-candidates.yml', import.meta.url), 'utf8').replace(/\r\n/gu, '\n');
const jobScalar = workflow.match(/^  build:\n[\s\S]*?^    timeout-minutes: (.+)$/m)?.[1];
const buildStep = workflow.split('- name: Build unsigned candidates without publishing\n')[1]?.split(/\n      - /)[0];
const buildScalar = buildStep?.match(/(?:^|\n)        timeout-minutes: (.+)/)?.[1];
function selectedBudget(scalar, target) {
  if (/^\d+$/.test(scalar ?? '')) return Number(scalar);
  const selected = scalar?.match(/^\$\{\{ matrix\.id == 'darwin-x64' && (\d+) \|\| (?:matrix\.id == 'win32-x64' && (\d+) \|\| )?(\d+) \}\}$/);
  assert.ok(selected, 'Candidate budgets must remain explicit and bounded');
  return Number(selected[target === 'darwin-x64' ? 1 : target === 'win32-x64' && selected[2] ? 2 : 3]);
}
const jobBudget = target => selectedBudget(jobScalar, target);
const buildBudget = target => selectedBudget(buildScalar, target);

test('cold Intel preparation and build leave measured post-build gates plus headroom', () => {
  // QA8 run 45967310951: preparation took 26m11s, then the 40-minute
  // build step timed out. No renderer/window QA ran in that attempt.
  // Successful B2 run 45944597379 needed 14m16s after its build.
  const observedPreparationSeconds = 26 * 60 + 11;
  const observedSuccessfulPostBuildSeconds = 14 * 60 + 16;
  const headroom = jobBudget('darwin-x64') * 60 - observedPreparationSeconds
    - buildBudget('darwin-x64') * 60 - observedSuccessfulPostBuildSeconds - 60 * 60;
  assert.equal(headroom, 19 * 60 + 33,
    'Intel must retain room for all observed final gates after a full cold build');
});

test('complete Windows runtime leaves time for both real installer privacy scans', () => {
  // Run 46331193940: preparation 32m42s, then the 40-minute build limit
  // interrupted portable auditing after the real setup scan passed 9,084 files.
  const observedPreparationSeconds = 32 * 60 + 42;
  const observedInterruptedBuildSeconds = 40 * 60 + 8;
  assert.ok(buildBudget('win32-x64') * 60 - observedInterruptedBuildSeconds >= 15 * 60,
    'The interrupted final audit needs bounded completion headroom');
  const plannedPostBuildSeconds = 30 * 60;
  assert.ok(jobBudget('win32-x64') * 60 - observedPreparationSeconds
    - buildBudget('win32-x64') * 60 - plannedPostBuildSeconds >= 30 * 60,
  'A full Windows build must retain its final QA/upload and cold-preparation margin');
});

for (const target of ['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64']) {
  test(`${target}: native runtime adds a bounded hour without reducing existing gates`, () => {
    assert.equal(jobBudget(target), target === 'darwin-x64' ? 180 : target === 'win32-x64' ? 155 : 135);
    assert.equal(buildBudget(target), ['darwin-x64', 'win32-x64'].includes(target) ? 60 : 40);
  });
}

test('cloud QA retains individual native limits and mandatory final audit/upload ordering', () => {
  const qa = readFileSync(new URL('../.github/workflows/desktop-recheck.yml', import.meta.url), 'utf8');
  assert.match(qa, /timeout-minutes: 120/);
  function step(name) {
    const parts = qa.replace(/\r\n/gu, '\n').split(`      - name: ${name}\n`);
    assert.equal(parts.length, 2, 'Required QA step must occur exactly once');
    return parts[1].split(/\n      - /u)[0];
  }
  assert.match(step('Execute complete native QA without compilation'), /(?:^|\n)        timeout-minutes: 80(?:\n|$)/u);
  assert.match(step('Audit final candidate files before upload'), /(?:^|\n)        timeout-minutes: 35(?:\n|$)/u);
  const audit = qa.indexOf('- name: Audit final candidate files before upload');
  const upload = qa.indexOf('- name: Upload privacy-checked candidate artifacts only');
  assert.ok(audit > 0 && upload > audit);
  assert.doesNotMatch(workflow, /node scripts\/smoke-desktop|Upload privacy-checked candidate artifacts only/);
  assert.match(workflow, /READER_VERIFY_UPGRADE: \$\{\{ inputs.verify_upgrade \}\}/);
  const scanner = workflow.split('- name: Install fixed Rust dependency scanner\n')[1]?.split(/\n      - /)[0];
  assert.match(scanner, /(?:^|\n)        timeout-minutes: 20(?:\n|$)/);
});
