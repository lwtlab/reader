import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { preparationResult } from './full-preparation-summary.mjs';

function fixture(t, { phase = 'system', mode = 'cold', bytes = 32, cached = false } = {}) {
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'full-preparation-summary-')));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = { RUNNER_TEMP: temp, GITHUB_REPOSITORY: 'lwtlab/reader', GITHUB_SHA: 'a'.repeat(40),
    GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_JOB: 'cold', PREPARATION_PHASE: phase,
    PREPARATION_CACHE_MODE: mode, [`READER_FULL_${phase.toUpperCase()}_STARTED_MS`]: '100' };
  const binding = { repository: env.GITHUB_REPOSITORY, sha: env.GITHUB_SHA, run: '123', attempt: '1', job: 'cold' };
  const apt = { kind: 'reader-public-apt-download-plan', phase: 'installed', binding,
    key: `reader-public-apt-v1-amd64-${'b'.repeat(64)}`, planSha256: 'c'.repeat(64), packages: ['ffmpeg'],
    plan: bytes ? [{ bytes, uri: 'https://archive.ubuntu.com/private-not-for-summary' }] : [],
    cache: { status: cached ? 'HIT' : 'MISS', files: bytes ? 1 : 0, restoredBytes: cached ? bytes : 0, downloadedBytes: cached ? 0 : bytes },
    timings: { updateMs: 3, installMs: 5 }, privateConfiguration: '/do-not-publish/private-path' };
  const receipt = { schemaVersion: 1, kind: 'reader-public-full-preparation', mode: phase === 'system' ? 'docker' : 'browsers', status: 'PASS',
    binding: { repository: env.GITHUB_REPOSITORY, workflow: env.GITHUB_SHA, run: '123', attempt: '1', job: 'cold' },
    host: { platform: 'linux', arch: 'x64', node: '24.22.0', os: 'ubuntu', version: '24.04' },
    policySha256: 'd'.repeat(64), durationMs: 20, stages: [{ stage: 'tool-validation', status: 'PASS', durationMs: 10 }],
    postgresImage: `sha256:${'e'.repeat(64)}`, browserVersions: { chromium: '149.0.1', firefox: '151.0', webkit: '26.5', chrome: '158.0.1' },
    rawOutput: 'DO_NOT_PUBLISH_RAW' };
  const aptFile = path.join(temp, `reader-full-${phase === 'system' ? 'system' : 'browser'}-apt/apt-state.json`);
  const receiptFile = path.join(temp, `reader-full-${phase === 'system' ? 'docker' : 'browsers'}.json`);
  mkdirSync(path.dirname(aptFile));
  const save = () => { writeFileSync(aptFile, JSON.stringify(apt)); writeFileSync(receiptFile, JSON.stringify(receipt)); };
  save();
  return { env, apt, receipt, aptFile, receiptFile, save, result: () => preparationResult({ env, now: 200 }) };
}

test('cold and warm evidence preserves only bounded facts, never source fields or subprocess output', t => {
  for (const phase of ['system', 'browsers']) for (const mode of ['cold', 'warm']) {
    const f = fixture(t, { phase, mode, cached: mode === 'warm' });
    const result = f.result(), serialized = JSON.stringify(result);
    assert.equal(result.apt.status, mode === 'warm' ? 'HIT' : 'MISS');
    assert.equal(result.durationMs, 100);
    assert.equal(result.apt.bytes, 32);
    assert(!/private-path|https:|DO_NOT_PUBLISH|rawOutput|privateConfiguration/.test(serialized));
  }
});

test('warm diagnostic rejects a successful installation that downloaded packages', t => {
  const f = fixture(t, { mode: 'warm' }); assert.throws(f.result);
});

test('empty download closure is NOT_REQUIRED and cannot be reported as a cache hit', t => {
  const f = fixture(t, { mode: 'warm', bytes: 0 }); assert.equal(f.result().apt.status, 'NOT_REQUIRED');
});

test('rejects receipt from another attempt or job even if every tool passed', t => {
  const f = fixture(t); f.receipt.binding.attempt = '2'; f.save(); assert.throws(f.result);
  f.receipt.binding.attempt = '1'; f.apt.binding.job = 'other'; f.save(); assert.throws(f.result);
});

test('rejects incomplete installation, failed launches and impossible byte accounting', t => {
  const f = fixture(t); f.apt.phase = 'planned'; f.save(); assert.throws(f.result);
  f.apt.phase = 'installed'; f.receipt.stages[0].status = 'FAIL'; f.save(); assert.throws(f.result);
  f.receipt.stages[0].status = 'PASS'; f.apt.cache.downloadedBytes = -1; f.save(); assert.throws(f.result);
});

test('receipts must be actual regular files in the owned runner directory', t => {
  const f = fixture(t); const actual = f.receiptFile + '.actual';
  writeFileSync(actual, readFileSync(f.receiptFile)); rmSync(f.receiptFile); symlinkSync(actual, f.receiptFile);
  assert.throws(f.result);
});

test('CLI start refuses a project escape before appending GitHub environment commands', t => {
  const f = fixture(t), file = path.join(f.env.RUNNER_TEMP, 'env'); writeFileSync(file, '');
  const result = spawnSync(process.execPath, [new URL('./full-preparation-summary.mjs', import.meta.url).pathname, 'start'],
    { env: { ...process.env, ...f.env, GITHUB_ENV: file, PREPARATION_PLAYWRIGHT_ROOT: '../outside' }, encoding: 'utf8' });
  assert.equal(result.status, 1); assert.equal(readFileSync(file, 'utf8'), '');
});
