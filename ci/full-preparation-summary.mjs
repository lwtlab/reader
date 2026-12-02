import assert from 'node:assert/strict';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PREPARATION_TOOLS } from './reader-full-preparation.mjs';

const phases = new Set(['system', 'browsers']);
const modes = new Set(['normal', 'cold', 'warm']);
const hash = /^[a-f0-9]{64}$/;
function number(value) { assert(Number.isSafeInteger(value) && value >= 0); return value; }
function read(file, temp) {
  assert(file.startsWith(temp + path.sep));
  assert.equal(realpathSync(file), file);
  const stat = lstatSync(file); assert(stat.isFile() && stat.nlink === 1 && stat.size <= 8 * 1024 * 1024);
  return JSON.parse(readFileSync(file, 'utf8'));
}
function timings(values) {
  assert(values && typeof values === 'object' && !Array.isArray(values));
  return Object.fromEntries(Object.entries(values).map(([name, value]) => { assert(/^[a-zA-Z]+Ms$/.test(name)); return [name, number(value)]; }));
}
function toolReceipt(file, temp, env, mode) {
  const value = read(file, temp);
  assert.equal(value.schemaVersion, 1);
  assert.equal(value.kind, 'reader-public-full-preparation');
  assert.equal(value.mode, mode); assert.equal(value.status, 'PASS');
  assert.deepEqual(value.binding, { repository: env.GITHUB_REPOSITORY, workflow: env.GITHUB_SHA,
    run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, job: env.GITHUB_JOB });
  assert.deepEqual(value.host, { platform: 'linux', arch: PREPARATION_TOOLS.arch,
    node: PREPARATION_TOOLS.node, os: 'ubuntu', version: PREPARATION_TOOLS.os });
  assert.match(value.policySha256, hash);
  assert(Array.isArray(value.stages) && value.stages.length > 0 && value.stages.length <= 20);
  for (const row of value.stages) {
    assert(/^[a-z][a-z-]+$/.test(row.stage)); assert(['PASS', 'REUSED'].includes(row.status)); number(row.durationMs);
  }
  return value;
}
function apt(file, temp, env) {
  const value = read(file, temp);
  assert.equal(value.kind, 'reader-public-apt-download-plan'); assert.equal(value.phase, 'installed');
  assert.equal(value.binding.repository, env.GITHUB_REPOSITORY); assert.equal(value.binding.sha, env.GITHUB_SHA);
  assert.equal(value.binding.run, env.GITHUB_RUN_ID); assert.equal(value.binding.attempt, env.GITHUB_RUN_ATTEMPT); assert.equal(value.binding.job, env.GITHUB_JOB);
  assert.match(value.planSha256, hash); assert.match(value.key, /^reader-public-apt-v1-(?:amd64|arm64)-[a-f0-9]{64}$/);
  assert(Array.isArray(value.plan)); assert.equal(value.cache.files, value.plan.length);
  assert(['HIT', 'MISS'].includes(value.cache.status));
  const bytes = value.plan.reduce((sum, item) => sum + number(item.bytes), 0);
  assert.equal(number(value.cache.downloadedBytes) + number(value.cache.restoredBytes), bytes);
  if (value.cache.status === 'HIT') assert.equal(value.cache.downloadedBytes, 0);
  if (value.cache.status === 'MISS') assert.equal(value.cache.restoredBytes, 0);
  return { key: value.key, planSha256: value.planSha256, packageCount: value.packages.length,
    files: number(value.cache.files), bytes, status: bytes ? value.cache.status : 'NOT_REQUIRED',
    restoredBytes: number(value.cache.restoredBytes), downloadedBytes: number(value.cache.downloadedBytes), timings: timings(value.timings) };
}
export function preparationResult({ env = process.env, now = Date.now() } = {}) {
  const phase = env.PREPARATION_PHASE, mode = env.PREPARATION_CACHE_MODE;
  assert(phases.has(phase) && modes.has(mode)); assert.equal(env.GITHUB_REPOSITORY, 'lwtlab/reader');
  assert.match(env.GITHUB_SHA ?? '', /^[a-f0-9]{40}$/);
  assert.match(env.GITHUB_JOB ?? '', /^[A-Za-z0-9_-]{1,100}$/);
  for (const key of ['GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']) assert.match(env[key] ?? '', /^[1-9][0-9]*$/);
  const temp = realpathSync(env.RUNNER_TEMP); assert.equal(temp, path.resolve(env.RUNNER_TEMP));
  const started = Number(env[`READER_FULL_${phase.toUpperCase()}_STARTED_MS`]); assert(Number.isSafeInteger(started) && started > 0 && started <= now);
  const result = { schemaVersion: 1, kind: 'reader-public-full-preparation-result', status: 'PASS', phase, mode,
    repository: env.GITHUB_REPOSITORY, workflow: env.GITHUB_SHA, run: Number(env.GITHUB_RUN_ID), attempt: Number(env.GITHUB_RUN_ATTEMPT), job: env.GITHUB_JOB,
    durationMs: now - started, apt: null };
  if (phase === 'system') {
    result.apt = apt(path.join(temp, 'reader-full-system-apt/apt-state.json'), temp, env);
    const docker = toolReceipt(path.join(temp, 'reader-full-docker.json'), temp, env, 'docker');
    assert.match(docker.postgresImage, /^sha256:[a-f0-9]{64}$/);
    result.postgresImage = docker.postgresImage;
    result.dockerDurationMs = number(docker.durationMs);
  } else {
    const browsers = toolReceipt(path.join(temp, 'reader-full-browsers.json'), temp, env, 'browsers');
    assert.deepEqual(Object.keys(browsers.browserVersions), ['chromium', 'firefox', 'webkit', 'chrome']);
    for (const version of Object.values(browsers.browserVersions)) assert(/^[0-9]+(?:\.[0-9]+){0,4}(?:[a-z][a-z0-9]*)?$/.test(version));
    result.browserVersions = browsers.browserVersions;
    result.browserDurationMs = number(browsers.durationMs);
    result.browserStages = browsers.stages.map(row => {
      assert(/^[a-z][a-z-]+$/.test(row.stage)); assert(['PASS', 'REUSED'].includes(row.status));
      return { stage: row.stage, status: row.status, durationMs: number(row.durationMs) };
    });
    // This receipt contains only fixed field names, versions, counts and digests.
    if (existsSync(path.join(temp, 'reader-full-browser-apt/apt-state.json')))
      result.apt = apt(path.join(temp, 'reader-full-browser-apt/apt-state.json'), temp, env);
  }
  if (result.apt?.bytes) {
    if (mode === 'cold') assert.equal(result.apt.status, 'MISS', 'Diagnostic cold must not restore package downloads');
    if (mode === 'warm') { assert.equal(result.apt.status, 'HIT', 'Diagnostic warm requires an actual exact cache hit'); assert.equal(result.apt.downloadedBytes, 0); }
  }
  return result;
}
function main() {
  const [operation, ...args] = process.argv.slice(2), env = process.env;
  assert(phases.has(env.PREPARATION_PHASE) && modes.has(env.PREPARATION_CACHE_MODE));
  if (operation === 'start') {
    assert.equal(args.length, 0); assert(env.GITHUB_ENV);
    assert(['ci/full-preparation-tools', 'source/apps/reader'].includes(env.PREPARATION_PLAYWRIGHT_ROOT));
    appendFileSync(env.GITHUB_ENV, `READER_FULL_${env.PREPARATION_PHASE.toUpperCase()}_STARTED_MS=${Date.now()}\n`);
    return;
  }
  assert.equal(operation, 'finish'); assert.equal(args.length, 2); assert.equal(args[0], '--output');
  const result = preparationResult(), temp = realpathSync(env.RUNNER_TEMP);
  const directory = path.join(temp, 'reader-full-preparation-results');
  if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
  assert.equal(realpathSync(directory), directory); assert(lstatSync(directory).isDirectory());
  const receipt = path.join(directory, `${result.phase}.json`);
  writeFileSync(receipt, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  appendFileSync(args[1], `receipt=${receipt}\n`);
  console.log(JSON.stringify({ status: 'PASS', phase: result.phase, mode: result.mode, durationMs: result.durationMs,
    apt: result.apt ? { status: result.apt.status, files: result.apt.files, downloadedBytes: result.apt.downloadedBytes } : 'ALREADY_PRESENT' }));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch { console.error('Public Full preparation result rejected'); process.exitCode = 1; }
}
