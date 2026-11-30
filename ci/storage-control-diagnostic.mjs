// Temporary, fixed-input native diagnosis. This produces no release qualification.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { importQualified } from './cloud-checkpoint.mjs';
import { sourceProcessEnvironment } from './source-process-env.mjs';
import { verifyQaSource } from './verify-qa-source.mjs';

export const DIAGNOSTIC_SOURCE = '1226976f05d196fe9d158b41d38f6a7f8386a89c';
const ci = fileURLToPath(new URL('.', import.meta.url));
const approved = JSON.parse(readFileSync(new URL('./checkpoint-import-baselines.json', import.meta.url)))['win32-x64'];
export function diagnosticEnvironment(input) {
  const env = sourceProcessEnvironment(input);
  function canonical(name, value) {
    for (const key of Object.keys(env)) if (key.toLowerCase() === name.toLowerCase()) delete env[key];
    env[name] = value;
  }
  // process.env on Windows performs case-insensitive lookup; spreading it into
  // a plain object does not. Normalize only this fixed diagnostic's inputs.
  for (const name of ['SystemRoot', 'RUNNER_TEMP']) {
    const values = Object.entries(env).filter(([key]) => key.toLowerCase() === name.toLowerCase()).map(([, value]) => value);
    assert.ok(values.length && values.every(value => typeof value === 'string' && value.length && value === values[0]), `Missing or ambiguous diagnostic ${name}`);
    canonical(name, values[0]);
  }
  canonical('PSModulePath', path.join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules'));
  canonical('READER_INSTALLER_TEST_DISPOSABLE', '1');
  return env;
}

export function applyDiagnosticEnvironment(input = process.env) {
  const env = diagnosticEnvironment(input);
  for (const name of Object.keys(input)) if (!Object.hasOwn(env, name)) delete input[name];
  // Private original adapters also read the current process environment before
  // spawning. Restore canonical safe values after deleting their old spellings.
  for (const [name, value] of Object.entries(env)) input[name] = value;
  return env;
}

export function fixedApproval(value = approved) {
  assert.equal(value.source_ref, DIAGNOSTIC_SOURCE);
  assert.equal(value.qa_source_ref, DIAGNOSTIC_SOURCE);
  assert.equal(value.run_id, 46365309531);
  assert.equal(value.artifact_id, 15356205376);
  assert.equal(value.artifact_name, 'reader-win32-x64-candidate');
  assert.equal(value.archive_digest, 'sha256:7810270fb61b1ddc2e03435bfdc1c00b96bc12acb8eb5c220371bb88cb259efe');
  assert.equal(value.workflow_ref, 'a1376cc475b60d3316152d787a80b345fef0134a');
  assert.equal(value.version, '0.26.3'); assert.equal(value.profile, 'core');
  assert.equal(value.update_policy, 'project-authenticated-v1');
  assert.equal(value.include_runtime, true); assert.equal(value.enable_updates, true); assert.equal(value.verify_upgrade, true);
  assert.equal(value.recheck_qa_source_ref, DIAGNOSTIC_SOURCE);
  assert.deepEqual(Object.keys(value).sort(), ['os', 'run_id', 'artifact_id', 'artifact_name', 'archive_digest',
    'source_ref', 'workflow_ref', 'version', 'profile', 'update_policy', 'include_runtime', 'enable_updates',
    'verify_upgrade', 'qa_source_ref', 'recheck_qa_source_ref'].sort());
  assert.equal(value.os, 'windows-latest');
  return value;
}

export function diagnosticPlan(source, candidate, node = process.execPath) {
  // The historical Actions outer shell was pwsh (PowerShell 7). The original
  // deny helper still independently invokes Windows PowerShell 5 unchanged.
  const powershell = 'pwsh';
  const controls = ['scripts/verify-desktop-storage-volume.mjs'];
  const storage = [path.join(ci, 'verify-qa-source.mjs'), 'run-volume-qa', '--source', source,
    '--source-ref', DIAGNOSTIC_SOURCE, '--entry', 'smoke-desktop-storage.mjs', '--candidate', candidate];
  const powershellCase = (id, args) => ({ id, command: powershell,
    args: ['-NoProfile', '-NonInteractive', '-Command',
      "$env:PSModulePath=Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\Modules'; $qaArgs=@($env:READER_DIAGNOSTIC_ARGS | ConvertFrom-Json); & $env:READER_DIAGNOSTIC_NODE @qaArgs; exit $LASTEXITCODE"],
    env: { READER_DIAGNOSTIC_NODE: node, READER_DIAGNOSTIC_ARGS: JSON.stringify(args) } });
  return [
    { id: 'original-controls-direct', command: node, args: controls, env: {} },
    powershellCase('original-controls-powershell', controls),
    { id: 'original-storage-direct', command: node, args: storage, env: {} },
    powershellCase('original-storage-powershell', storage),
  ];
}

export function placeDiagnosticCandidate(source, input) {
  // The unchanged production entry requires a direct application-owned core
  // target. Move the verified flat files without extracting or rebuilding them.
  const canonical = filename => process.platform === 'win32' ? filename.toLowerCase() : filename;
  const reader = path.join(source, 'apps/reader');
  assert.equal(canonical(realpathSync.native(reader)), canonical(reader), 'Diagnostic candidate ancestors must not redirect');
  for (const directory of [path.join(reader, 'release'), path.join(reader, 'release/core')]) {
    let info;
    try { info = lstatSync(directory); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!info) mkdirSync(directory);
    else assert.ok(info.isDirectory() && !info.isSymbolicLink(), 'Diagnostic candidate ancestors must not redirect');
    assert.equal(canonical(realpathSync.native(directory)), canonical(directory), 'Diagnostic candidate ancestors must not redirect');
  }
  const base = path.join(reader, 'release/core');
  const candidate = path.join(base, 'win32-x64');
  assert.throws(() => lstatSync(candidate), error => error.code === 'ENOENT', 'Refusing an existing application candidate');
  renameSync(path.join(input, 'candidate'), candidate);
  return candidate;
}

export async function executeDiagnosticCases(plan, execute, save = () => {}) {
  const cases = plan.map(({ id }) => ({ id, status: 'NOT_RUN', code: null }));
  save(cases);
  for (let i = 0; i < plan.length; i++) {
    cases[i].status = 'RUNNING'; save(cases);
    try {
      const code = await execute(plan[i]);
      cases[i] = { id: plan[i].id, status: code === 0 ? 'PASS' : 'FAIL', code };
    } catch (error) {
      console.error(`[storage-diagnostic] ${plan[i].id}`, error);
      cases[i] = { id: plan[i].id, status: 'FAIL', code: null };
    }
    save(cases);
  }
  return { kind: 'reader-fixed-storage-diagnostic', qualification: 'UNQUALIFIED',
    sourceRef: DIAGNOSTIC_SOURCE, status: cases.every(c => c.status === 'PASS') ? 'PASS' : 'FAIL', cases };
}

function execute(step, cwd, env) {
  console.log(`[storage-diagnostic] begin ${step.id}`);
  return new Promise((resolve, reject) => {
    const child = spawn(step.command, step.args, { cwd, env: { ...env, ...step.env }, stdio: ['ignore', 'inherit', 'inherit'] });
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
}

// Authored builtins-only probe. Results distinguish a real OS denial from an
// unexpected write success; never substitute these results for the API fixture.
export const ATOMIC_PROBE = `
const fs=require('node:fs'),path=require('node:path');
const directory=process.argv[2],file=path.join(directory,'config.json');
const operations={overwrite:()=>fs.writeFileSync(file,'changed'),create:()=>fs.writeFileSync(path.join(directory,'new.json'),'new',{flag:'wx'}),atomic:()=>{const temporary=path.join(directory,'atomic.tmp');try{fs.writeFileSync(temporary,'atomic',{flag:'wx',mode:0o600,flush:true});fs.renameSync(temporary,file)}finally{try{fs.unlinkSync(temporary)}catch(e){if(e.code!=='ENOENT')throw e}}}};
const results={};for(const [name,run] of Object.entries(operations)){try{run();results[name]='WRITE_SUCCEEDED'}catch(e){results[name]=e.code||e.name}}
console.log(JSON.stringify({runtime:process.versions.electron?'electron':'node',results}));
process.exitCode=Object.values(results).every(v=>v==='EACCES'||v==='EPERM')?0:1;
`;

async function runtimeComparison(source, candidate, env, save) {
  const scripts = path.join(source, 'apps/reader/scripts');
  const installer = await import(pathToFileURL(path.join(scripts, 'desktop-installer-target.mjs')));
  const { boundedStorageVolume } = await import(pathToFileURL(path.join(scripts, 'desktop-storage-volume.mjs')));
  const { denyConfigWrites } = await import(pathToFileURL(path.join(scripts, 'desktop-storage-probe.mjs')));
  const root = mkdtempSync(path.join(env.RUNNER_TEMP, 'reader-fixed-runtime-'));
  const volume = boundedStorageVolume(root);
  let installed;
  try {
    installer.requireDisposableHost('win32');
    installer.verifiedInstallerArtifacts(candidate, 'win32', 'x64');
    const installRoot = path.join(root, 'install'); mkdirSync(installRoot);
    installed = await installer.createInstallerTarget(candidate, installRoot, 'win32', 'x64');
    await installed.install();
    await volume.open();
    const probe = path.join(root, 'atomic.cjs'); writeFileSync(probe, ATOMIC_PROBE);
    const cases = [];
    for (const [id, command, extra] of [['node-actual-acl', process.execPath, {}],
      ['electron-actual-acl', installed.executable, { ELECTRON_RUN_AS_NODE: '1' }]]) {
      const directory = path.join(volume.directory, id); mkdirSync(directory);
      const file = path.join(directory, 'config.json'); writeFileSync(file, 'original', { mode: 0o600 });
      const restore = await denyConfigWrites(file);
      try {
        const identity = await installer.run(path.join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
          ['-NoProfile', '-NonInteractive', '-Command',
            "$i=[Security.Principal.WindowsIdentity]::GetCurrent();$s=[Security.Cryptography.SHA256]::Create();[pscustomobject]@{sidHash=([BitConverter]::ToString($s.ComputeHash([Text.Encoding]::UTF8.GetBytes($i.User.Value)))).Replace('-','');admin=([Security.Principal.WindowsPrincipal]::new($i)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator);acl=@((Get-Acl -LiteralPath $env:READER_DIAGNOSTIC_FILE).Access|ForEach-Object{[pscustomobject]@{rights=$_.FileSystemRights.ToString();type=$_.AccessControlType.ToString();inherited=$_.IsInherited;currentSid=($_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $i.User.Value)}})}|ConvertTo-Json -Depth 4 -Compress"],
          { env: { ...env, READER_DIAGNOSTIC_FILE: file } });
        console.log('[storage-diagnostic] bounded ACL projection', identity);
        console.log('[storage-diagnostic] token privilege names and state', await installer.run(
          path.join(env.SystemRoot, 'System32/whoami.exe'), ['/priv', '/fo', 'csv', '/nh'], { env }));
        const code = await execute({ id, command, args: [probe, directory], env: extra }, scripts, env);
        cases.push({ id, status: code === 0 ? 'PASS' : 'FAIL', code }); save(cases);
      } finally { await restore(); }
    }
    await installed.remove();
    return cases;
  } finally {
    // Never remove a still-mounted volume or live installation on cleanup error.
    const failures = [];
    for (const cleanup of [() => volume.cleanup(), () => installed?.cleanup()]) {
      try { await cleanup(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Native diagnostic cleanup failed');
    rmSync(root, { recursive: true });
  }
}

async function main() {
  const [action, sourceArg, outputArg] = process.argv.slice(2);
  fixedApproval();
  if (action === 'prepare') {
    assert.equal(sourceArg, 'diagnostic-input'); assert.equal(outputArg, undefined);
    await importQualified('win32-x64', path.resolve(sourceArg));
    console.log('Fixed original qualified artifact verified; no native code executed.');
    return;
  }
  assert.equal(action, 'run');
  assert.equal(process.platform, 'win32'); assert.equal(process.arch, 'x64');
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
  assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  const env = applyDiagnosticEnvironment();
  const source = realpathSync.native(path.resolve(sourceArg)), output = path.resolve(outputArg);
  assert.deepEqual(JSON.parse(readFileSync(path.resolve(source, '../diagnostic-input/origin.json'))), fixedApproval());
  verifyQaSource({ source, sourceRef: DIAGNOSTIC_SOURCE });
  const candidate = placeDiagnosticCandidate(source, path.resolve(source, '../diagnostic-input'));
  process.env.READER_INSTALLER_TEST_DISPOSABLE = '1'; process.env.PSModulePath = env.PSModulePath;
  mkdirSync(output, { mode: 0o700 });
  const save = cases => console.log('[storage-diagnostic] case-states', JSON.stringify({
    kind: 'reader-fixed-storage-diagnostic', qualification: 'UNQUALIFIED', sourceRef: DIAGNOSTIC_SOURCE, cases,
  }));
  // Import only after credentials/command channels are removed, before original
  // native scripts execute. Independently verify every installer byte again.
  const adapter = await import(pathToFileURL(path.join(source, 'apps/reader/scripts/desktop-installer-target.mjs')));
  adapter.requireDisposableHost('win32'); adapter.verifiedInstallerArtifacts(candidate, 'win32', 'x64');
  const result = await executeDiagnosticCases(diagnosticPlan(source, candidate),
    step => execute(step, path.join(source, 'apps/reader'), env), save);
  let runtime = [];
  try { runtime = await runtimeComparison(source, candidate, env, cases => save([...result.cases, ...cases])); }
  catch (error) { console.error('[storage-diagnostic] runtime comparison', error); runtime.push({ id: 'runtime-comparison', status: 'FAIL', code: null }); }
  result.cases.push(...runtime); result.status = result.cases.every(c => c.status === 'PASS') ? 'PASS' : 'FAIL';
  save(result.cases);
  adapter.verifiedInstallerArtifacts(candidate, 'win32', 'x64');
  verifyQaSource({ source, sourceRef: DIAGNOSTIC_SOURCE });
  process.exitCode = result.status === 'PASS' ? 0 : 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
