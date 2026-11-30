import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// All content is authored here. These are the 19 public text-file classes that
// were outside the executable-extension attributes in the failing checkout.
const auditedPaths = [
  '.github/CODEOWNERS',
  ...Array.from({ length: 14 }, (_, i) => `ci/authored-policy-${i + 1}.md`),
  'ci/reader-native-github-known-hosts',
  'ci/reader-native-source-acl.ps1',
  'scripts/.gitattributes',
  'scripts/release/.gitattributes',
];
const noticePath = 'AUTHORED-CRLF-NOTICE.txt';
const notice = Buffer.from('Authored synthetic redistribution notice.\r\nThese original CRLF bytes are intentional.\r\n');
const scope = ['ci', 'scripts', '.github'];

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'reader-checkout-eol-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const globalConfig = path.join(root, 'isolated-global.gitconfig'); writeFileSync(globalConfig, '');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const source = path.join(root, 'authored original source 中文'); mkdirSync(source);
  git(source, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Authored Checkout Fixture'], ['user.email', 'fixture@example.invalid'],
    ['commit.gpgsign', 'false'], ['core.autocrlf', 'false'], ['core.eol', 'lf'], ['core.safecrlf', 'false'],
    ['core.hooksPath', path.join(source, '.git', 'unused-authored-hooks')]]) git(source, 'config', key, value);
  function put(name, bytes) { const file = path.join(source, name); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, bytes); }
  put('.gitattributes', '*.mjs text eol=lf\n*.json text eol=lf\n*.yml text eol=lf\n*.sh text eol=lf\n');
  for (const name of auditedPaths) put(name, name.endsWith('.gitattributes')
    ? '*.mjs text eol=lf\n' : `Authored synthetic content for ${name}\nUnchanged policy bytes.\n`);
  put('ci/authored-executable.mjs', '// Authored executable fixture pinned to LF.\n');
  put(noticePath, notice);
  git(source, 'add', '.'); git(source, 'commit', '-qm', 'Authored immutable checkout evidence');
  const sourceRef = git(source, 'rev-parse', 'HEAD').toString().trim();
  assert.deepEqual(git(source, 'show', `${sourceRef}:${noticePath}`), notice);
  function clone(name, canonical) {
    const target = path.join(root, name);
    const config = canonical ? ['--config', 'core.autocrlf=false', '--config', 'core.eol=lf']
      : ['--config', 'core.autocrlf=true'];
    git(root, 'clone', '-q', '--no-hardlinks', ...config, source, target);
    return target;
  }
  const guard = target => spawnSync('git', ['-C', target, 'diff', '--no-ext-diff', '--no-textconv', '--exit-code', sourceRef, '--', ...scope],
    { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { root, env, sourceRef, git, clone, guard };
}

test('late canonical configuration reproduces the actual 19-class EOL-only final guard failure', t => {
  const f = fixture(t), old = f.clone('old Windows-style checkout', false);
  const initial = f.guard(old); assert.equal(initial.status, 0, initial.stderr);
  for (const name of auditedPaths) assert.ok(readFileSync(path.join(old, name)).includes(Buffer.from('\r\n')), name);
  f.git(old, 'config', 'core.autocrlf', 'false'); f.git(old, 'config', 'core.eol', 'lf');
  const failed = f.guard(old); assert.equal(failed.status, 1, failed.stderr);
  const changed = f.git(old, 'diff', '--name-only', f.sourceRef, '--', ...scope).toString().trim().split('\n');
  assert.deepEqual(changed.sort(), [...auditedPaths].sort());
  for (const name of changed) {
    const original = f.git(old, 'show', `${f.sourceRef}:${name}`);
    const actual = readFileSync(path.join(old, name));
    assert.notDeepEqual(actual, original);
    assert.deepEqual(Buffer.from(actual.toString().replace(/\r\n/g, '\n')), original, name);
  }
  assert.deepEqual(readFileSync(path.join(old, noticePath)), notice);
});

test('canonical configuration before the first checkout stays clean and preserves authored CRLF notice bytes', t => {
  const f = fixture(t), current = f.clone('new canonical checkout', true);
  const initial = f.guard(current); assert.equal(initial.status, 0, initial.stderr);
  f.git(current, 'config', 'core.autocrlf', 'false'); f.git(current, 'config', 'core.eol', 'lf');
  const unchanged = f.guard(current); assert.equal(unchanged.status, 0, unchanged.stderr);
  for (const name of auditedPaths) assert.deepEqual(readFileSync(path.join(current, name)), f.git(current, 'show', `${f.sourceRef}:${name}`));
  assert.deepEqual(readFileSync(path.join(current, noticePath)), notice);
  writeFileSync(path.join(current, 'ci/authored-policy-1.md'), 'Authored intentional semantic policy change.\n');
  const changed = f.guard(current); assert.equal(changed.status, 1, changed.stderr);
  assert.match(changed.stdout, /Authored intentional semantic policy change/);
  assert.deepEqual(f.git(current, 'diff', '--name-only', f.sourceRef, '--', ...scope).toString().trim().split('\n'), ['ci/authored-policy-1.md']);
  assert.deepEqual(readFileSync(path.join(current, noticePath)), notice);
});

test('the real cloud workflow sets Windows checkout policy before its first public checkout', () => {
  const workflow = readFileSync(new URL('../.github/workflows/desktop-recheck.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const qa = workflow.slice(workflow.indexOf('\n  qa:\n'));
  const marker = '      - name: Configure canonical Windows checkout\n';
  assert.equal(qa.split(marker).length, 2);
  assert.ok(qa.indexOf(marker) < qa.indexOf('      - uses: actions/checkout@v4'), 'Windows policy must precede the first public checkout');
  const step = qa.split(marker)[1].split('\n      - ')[0];
  assert.ok(step.includes('shell: bash')); assert.ok(step.includes("if: runner.os == 'Windows'"));
  assert.ok(step.includes('git config --global core.autocrlf false')); assert.ok(step.includes('git config --global core.eol lf'));
  assert.ok(qa.includes('git diff --no-ext-diff --no-textconv --exit-code "$GITHUB_SHA" -- ci scripts .github'));
  assert.doesNotMatch(qa, /git (?:reset|restore)|--ignore-(?:space|whitespace)/);
  const publicCi = readFileSync(new URL('../.github/workflows/public-ci.yml', import.meta.url), 'utf8');
  const hosts = publicCi.slice(publicCi.indexOf('  checkpoint-hosts:'), publicCi.indexOf('  windows-qa-source:'));
  assert.ok(hosts.includes('ci/checkpoint-checkout.test.mjs'));
  assert.ok(hosts.includes('os: [ubuntu-22.04, windows-latest, macos-15, macos-15-intel]'));
});

test('original structured native result enters only the encrypted diagnostic path without being rewritten', t => {
  const workflow = readFileSync(new URL('../.github/workflows/desktop-recheck.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const marker = '      - name: Encrypt private recheck diagnostics\n';
  assert.equal(workflow.split(marker).length, 2);
  const encrypt = workflow.split(marker)[1].split('\n      - ')[0];
  assert.ok(encrypt.includes('if: always()'));
  assert.ok(encrypt.includes('if [[ -f cloud-state/qa-result/result.json ]]; then'));
  assert.ok(encrypt.includes('cat cloud-state/qa-result/result.json >> "$RUNNER_TEMP/reader-private-build.log"'));
  assert.ok(encrypt.indexOf('cat cloud-state/qa-result/result.json') < encrypt.indexOf('node ci/seal-log.mjs'));
  const audit = workflow.split('      - name: Audit final candidate files before upload\n')[1].split('\n      - ')[0];
  assert.ok(audit.includes('--result "$GITHUB_WORKSPACE/cloud-state/qa-result/result.json"'));
  assert.ok(workflow.indexOf('      - name: Audit final candidate files before upload\n') < workflow.indexOf(marker));
  const upload = workflow.split('      - name: Upload encrypted recheck diagnostics\n')[1];
  assert.ok(upload.includes('retention-days: 3'));
  assert.ok(upload.includes('path: ${{ runner.temp }}/reader-private-build.log.enc.json'));
  assert.doesNotMatch(upload, /path:[^\n]*(?:result\.json|private-qa\.log)|cloud-state\/qa-result/);

  // Execute the actual workflow's capture commands with authored files. Leave
  // production encryption/key handling to its existing tests; no real key here.
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'reader-original-qa-log-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'cloud-state/qa-result'), { recursive: true });
  const runnerTemp = path.join(root, 'owned runner temp'); mkdirSync(runnerTemp);
  const original = Buffer.from('{\r\n  "status": "FAIL",\r\n  "kind": "authored-original-native-result",\r\n  "tasks": [{"id":"authored-case","status":"FAIL"}]\r\n}\r\n');
  const resultFile = path.join(root, 'cloud-state/qa-result/result.json'); writeFileSync(resultFile, original);
  writeFileSync(path.join(root, 'cloud-state/qa-result/private-qa.log'), 'Authored private native output.\n');
  const command = encrypt.split('        run: |\n')[1].split('          node ci/seal-log.mjs')[0]
    .split('\n').map(line => line.startsWith('          ') ? line.slice(10) : line).join('\n');
  const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git/bin/bash.exe') : 'bash';
  const execution = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', command],
    { cwd: root, env: { ...process.env, RUNNER_TEMP: runnerTemp }, encoding: 'utf8' });
  assert.equal(execution.status, 0, execution.stderr); assert.equal(execution.stdout, '');
  assert.deepEqual(readFileSync(resultFile), original);
  const log = readFileSync(path.join(runnerTemp, 'reader-private-build.log'));
  assert.deepEqual(log, Buffer.concat([Buffer.from('Authored private native output.\n\n--- reader-original-native-qa-result.json ---\n'),
    original, Buffer.from('\n--- end reader-original-native-qa-result.json ---\n')]));
});
