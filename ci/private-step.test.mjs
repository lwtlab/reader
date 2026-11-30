import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('private output and spawn failures stay out of the public console', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'reader-log-contract-'));
  try {
    mkdirSync(path.join(temp, 'source'));
    const invoke = (command, args = []) => spawnSync(process.execPath,
      [fileURLToPath(new URL('./private-step.mjs', import.meta.url)), 'probe', 'source', command, ...args],
      { cwd: temp, env: { ...process.env, RUNNER_TEMP: temp }, encoding: 'utf8' });
    for (const exit of [0, 7]) {
      const result = invoke(process.execPath, ['-e', `console.log('SYNTHETIC-PRIVATE-OUT');console.error('SYNTHETIC-PRIVATE-ERR');process.exit(${exit})`]);
      assert.equal(result.status, exit === 0 ? 0 : 1);
      assert.doesNotMatch(result.stdout + result.stderr, /SYNTHETIC-PRIVATE/);
    }
    const missing = invoke('reader-no-such-command');
    assert.equal(missing.status, 1);
    assert.doesNotMatch(missing.stdout + missing.stderr, /ENOENT|Spawn error|reader-no-such-command/);
    const log = readFileSync(path.join(temp, 'reader-private-build.log'), 'utf8');
    assert.match(log, /SYNTHETIC-PRIVATE-OUT/);
    assert.match(log, /SYNTHETIC-PRIVATE-ERR/);
    assert.match(log, /Spawn error:/);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('cloud application setup cannot inherit credentials or runner command-file channels', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'reader-clean-source-env-'));
  try {
    mkdirSync(path.join(temp, 'source'));
    const args = [fileURLToPath(new URL('./private-step.mjs', import.meta.url)), 'probe', 'source', process.execPath,
      '-e', 'for(const key of ["GITHUB_TOKEN","GH_TOKEN","READER_CHECKPOINT_PRIVATE_KEY","GITHUB_ENV","GITHUB_PATH","GITHUB_OUTPUT","BASH_ENV"]){if(process.env[key])throw Error("credential or command channel inherited");}if(process.env.GITHUB_ACTIONS!=="true")throw Error("native host identity missing");console.log("clean source environment");'];
    const result = spawnSync(process.execPath, args, { cwd: temp, encoding: 'utf8', env: { ...process.env,
      RUNNER_TEMP: temp, READER_CREDENTIAL_FREE_SOURCE: '1', GITHUB_ACTIONS: 'true',
      GITHUB_TOKEN: 'AUTHORED-READ-TOKEN', GH_TOKEN: 'AUTHORED-OTHER-TOKEN', READER_CHECKPOINT_PRIVATE_KEY: 'AUTHORED-KEY',
      GITHUB_ENV: path.join(temp, 'job-env'), GITHUB_PATH: path.join(temp, 'job-path'), GITHUB_OUTPUT: path.join(temp, 'output'), BASH_ENV: path.join(temp, 'shell-init') } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(path.join(temp, 'reader-private-build.log'), 'utf8'), /clean source environment/);
    assert.doesNotMatch(result.stdout + result.stderr, /AUTHORED/);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
