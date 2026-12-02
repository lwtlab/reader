import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { aptRequestProfileKey, installAptTools, parseAptUris, parseUbuntuMirrorList, planAptTools, verifyFreshAptState } from './apt-tools-cache.mjs';
const sha = b => createHash('sha256').update(b).digest('hex');
function fixture(t) {
  const root = realpathSync(mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'reader-apt-authored-'))); chmodSync(root, 0o755); t.after(() => rmSync(root, { recursive: true, force: true }));
  const publicTemp = realpathSync(mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'reader-apt-public-authored-'))); chmodSync(publicTemp, 0o755); t.after(() => rmSync(publicTemp, { recursive: true, force: true }));
  const paths = { publicTemp, os: path.join(root, 'os-release'), config: path.join(root, 'apt'), keyrings: path.join(root, 'keyrings'), lists: path.join(root, 'lists'), status: path.join(root, 'dpkg-status'), updates: path.join(root, 'updates'), rootUid: process.getuid() };
  for (const name of ['config', 'keyrings', 'lists', 'updates']) mkdirSync(paths[name]);
  writeFileSync(paths.os, 'ID=ubuntu\nVERSION_ID="24.04"\n'); writeFileSync(path.join(paths.config, 'sources.list'), 'deb http://archive.ubuntu.com/ubuntu noble main\n');
  writeFileSync(path.join(paths.keyrings, 'ubuntu.gpg'), 'authored-public-keyring'); writeFileSync(path.join(paths.lists, 'ubuntu_InRelease'), 'authored-signed-index-identity'); writeFileSync(paths.status, 'authored-clean-dpkg-state');
  const env = { RUNNER_TEMP: root, GITHUB_REPOSITORY: 'lwtlab/reader', GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '17', GITHUB_RUN_ATTEMPT: '1', GITHUB_JOB: 'public-tools', ImageOS: 'ubuntu24', ImageVersion: '20261201.1' };
  const payload = Buffer.from('authored-public-deb-bytes'); const item = { filename: 'authored_1.0_amd64.deb', uri: 'http://archive.ubuntu.com/ubuntu/pool/main/a/authored/authored_1.0_amd64.deb', bytes: payload.length, sha256: sha(payload) };
  const f = { root, paths, env, payload, item, installed: false, trace: [], publicNamespaces: [], state: path.join(root, 'state'), plan: [item] };
  f.run = (binary, original, options) => {
    assert.equal(options.env.LC_ALL, 'C'); assert.equal(options.env.DEBIAN_FRONTEND, 'noninteractive');
    let args = original;
    if (binary === '/usr/bin/sudo') { assert.equal(args[0], '--'); [binary, ...args] = args.slice(1); }
    f.trace.push({ binary, args: [...args] });
    if (binary === '/usr/bin/mktemp') {
      assert.deepEqual(args, ['-d', '--', path.join(paths.publicTemp, 'reader-public-apt.XXXXXXXXXX')]);
      const directory = path.join(paths.publicTemp, `reader-public-apt.${String(f.publicNamespaces.length + 1).padStart(10, '0')}`); mkdirSync(directory, { mode: 0o700 }); f.publicNamespaces.push(directory); return directory + '\n';
    }
    if (binary === '/usr/bin/chmod') { assert.equal(args[0], '0755'); assert.equal(args[1], '--'); assert(f.publicNamespaces.includes(args[2])); chmodSync(args[2], 0o755); return ''; }
    if (binary === '/usr/bin/rm') { assert.deepEqual(args.slice(0, 2), ['-rf', '--']); assert(f.publicNamespaces.includes(args[2])); rmSync(args[2], { recursive: true }); return ''; }
    if (binary === '/usr/bin/install') {
      if (args.includes('-d')) mkdirSync(args.at(-1), { mode: 0o755 });
      else { copyFileSync(args.at(-2), args.at(-1)); chmodSync(args.at(-1), 0o644); }
      return '';
    }
    if (binary === '/usr/bin/dpkg') { assert.deepEqual(args, ['--print-architecture']); return 'amd64\n'; }
    assert.equal(binary, '/usr/bin/apt-get');
    if (args[0] === '--version') return 'apt 2.8.3 (amd64)\n';
    for (const flag of ['Acquire::AllowInsecureRepositories=false', 'Acquire::AllowDowngradeToInsecureRepositories=false', 'Acquire::AllowWeakRepositories=false', 'APT::Get::AllowUnauthenticated=false', 'Acquire::Check-Valid-Until=true', 'APT::Update::Error-Mode=any']) assert(args.includes(flag));
    assert(!args.some(arg => ['--allow-unauthenticated', '--allow-downgrades', '--ignore-missing', '--fix-missing'].includes(arg)));
    if (args.at(-1) === 'update') return 'fresh signed repository verification\n';
    assert(args.includes('--yes') && args.includes('--no-remove') && args.includes('install') && args.at(-1) === 'ffmpeg');
    if (args.includes('--print-uris')) { assert(args.includes('Acquire::ForceHash=SHA256')); assert(!args.includes('-s')); return (f.installed ? [] : f.plan).map(item => `'${item.uri}' ${item.filename} ${item.bytes} SHA256:${item.sha256}`).join('\n') + '\n'; }
    const archive = args.find(arg => arg.startsWith('Dir::Cache::archives=')).slice('Dir::Cache::archives='.length);
    if (args.includes('--download-only')) {
      mkdirSync(path.join(archive, 'partial')); writeFileSync(path.join(archive, 'lock'), '');
      // This deliberately models APT's size-only fast path. Our verifier must
      // reject equal-size corruption before this production download step.
      for (const item of f.plan) if (!existsSync(path.join(archive, item.filename))) writeFileSync(path.join(archive, item.filename), f.payload);
    } else { f.installed = true; writeFileSync(paths.status, 'authored-installed-dpkg-state'); }
    return 'normal apt operation\n';
  };
  f.options = { env, paths, run: f.run }; f.planNow = () => planAptTools({ state: f.state, packages: ['ffmpeg'], ...f.options });
  return f;
}
function restore(f, source) { const directory = path.join(f.state, 'cache-debs'); mkdirSync(directory); copyFileSync(source, path.join(directory, f.item.filename)); return directory; }
function aptDownloads(f) { return f.trace.filter(x => x.args.includes('--download-only')); }

test('cold and warm perform fresh signed planning and normal installation with independent archives', t => {
  const cold = fixture(t), a = cold.planNow(); const installed = installAptTools({ state: cold.state, ...cold.options });
  assert.equal(a.phase, 'planned'); assert.equal(installed.cache.status, 'MISS'); assert.equal(installed.cache.downloadedBytes, cold.payload.length); assert.equal(installed.phase, 'installed');
  assert.equal(verifyFreshAptState(cold.state, cold.options).phase, 'installed');
  for (const timing of ['updateMs', 'resolveMs', 'restoreVerifyMs', 'copyMs', 'downloadMs', 'downloadVerifyMs', 'installMs']) assert(Number.isInteger(installed.timings[timing]));
  const warm = fixture(t); warm.env.ImageVersion = 'different-runner-image-same-public-byte-inputs'; const b = warm.planNow(); assert.equal(a.key, b.key);
  restore(warm, path.join(cold.state, 'cache-debs', cold.item.filename)); const result = installAptTools({ state: warm.state, ...warm.options });
  assert.equal(result.cache.status, 'HIT'); assert.equal(result.cache.downloadedBytes, 0); assert.equal(result.cache.restoredBytes, warm.payload.length);
  assert.equal(aptDownloads(warm).length, 1); assert.equal(warm.trace.filter(x => x.args.includes('update')).length, 1);
  assert.equal(warm.trace.filter(x => x.args.includes('install') && !x.args.includes('--print-uris') && !x.args.includes('--download-only')).length, 1);
  assert.equal(verifyFreshAptState(warm.state, warm.options).phase, 'installed');
  assert.throws(() => installAptTools({ state: warm.state, ...warm.options }), /single-use/);
});

test('equal-size corrupt restored bytes fail before APT size-only cache acceptance', t => {
  const f = fixture(t); f.planNow(); const dir = path.join(f.state, 'cache-debs'); mkdirSync(dir); writeFileSync(path.join(dir, f.item.filename), Buffer.alloc(f.payload.length, 0x78));
  assert.throws(() => installAptTools({ state: f.state, ...f.options }), /SHA256 mismatch/); assert.equal(aptDownloads(f).length, 0); assert.equal(f.installed, false);
});
for (const kind of ['symlink', 'hardlink', 'extra', 'directory', 'missing']) test(`restored ${kind} is rejected without an installation`, t => {
  const f = fixture(t); if (kind === 'missing') f.plan.push({ ...f.item, filename: 'required_1.0_amd64.deb' }); f.planNow(); const dir = path.join(f.state, 'cache-debs'); mkdirSync(dir); const target = path.join(dir, f.item.filename);
  const original = path.join(f.root, 'original.deb'); writeFileSync(original, f.payload);
  if (kind === 'symlink') symlinkSync(original, target);
  else if (kind === 'hardlink') linkSync(original, target);
  else if (kind === 'directory') mkdirSync(target);
  else { writeFileSync(target, f.payload); if (kind === 'extra') writeFileSync(path.join(dir, 'unexpected.deb'), f.payload); }
  assert.throws(() => installAptTools({ state: f.state, ...f.options })); assert.equal(f.installed, false); assert.equal(aptDownloads(f).length, 0);
});
for (const drift of ['index', 'dpkg', 'source', 'keyring', 'closure', 'run', 'attempt']) test(`${drift} drift invalidates planned proof`, t => {
  const f = fixture(t); f.planNow();
  if (drift === 'index') writeFileSync(path.join(f.paths.lists, 'ubuntu_InRelease'), 'new-index');
  if (drift === 'dpkg') writeFileSync(f.paths.status, 'new-status');
  if (drift === 'source') writeFileSync(path.join(f.paths.config, 'sources.list'), 'deb http://archive.ubuntu.com/ubuntu noble-updates main\n');
  if (drift === 'keyring') writeFileSync(path.join(f.paths.keyrings, 'ubuntu.gpg'), 'new-public-key');
  if (drift === 'closure') f.plan = [{ ...f.item, sha256: 'b'.repeat(64) }];
  if (drift === 'run') f.env.GITHUB_RUN_ID = '18'; if (drift === 'attempt') f.env.GITHUB_RUN_ATTEMPT = '2';
  assert.throws(() => verifyFreshAptState(f.state, f.options)); assert.equal(f.installed, false);
});

test('installed proof accepts expected dpkg change but rejects subsequent state drift', t => {
  const f = fixture(t); f.planNow(); installAptTools({ state: f.state, ...f.options });
  assert.equal(verifyFreshAptState(f.state, f.options).phase, 'installed'); writeFileSync(f.paths.status, 'later-dpkg-change');
  assert.throws(() => verifyFreshAptState(f.state, f.options), /drifted/);
});

test('candidate dependency update changes exact key while unchanged signed public inputs remain reusable', t => {
  const a = fixture(t), b = fixture(t); const old = a.planNow(); b.plan = [{ ...b.item, sha256: 'c'.repeat(64), filename: 'authored_1.1_amd64.deb' }]; assert.notEqual(old.key, b.planNow().key);
});

for (const source of ['deb [trusted=yes] http://archive.ubuntu.com/ubuntu noble main', 'deb [check-valid-until=no] http://archive.ubuntu.com/ubuntu noble main', 'deb file:/tmp/public noble main', 'deb https://user:password@archive.ubuntu.com/ubuntu noble main']) test('unsafe source configuration is rejected before update', t => {
  const f = fixture(t); writeFileSync(path.join(f.paths.config, 'sources.list'), source); assert.throws(() => f.planNow()); assert(!f.trace.some(x => x.args.includes('update')));
});

test('URI parser requires explicit SHA256 and approved public origins, never shell syntax', () => {
  const good = `'http://archive.ubuntu.com/ubuntu/pool/a.deb' a_1_amd64.deb 3 SHA256:${'a'.repeat(64)}`;
  assert.equal(parseAptUris(good)[0].bytes, 3);
  for (const text of [good.replace('SHA256:', 'MD5Sum:'), good.replace('archive.ubuntu.com', 'private.invalid'), good.replace('a_1_amd64.deb', '../a.deb'), good.replace('a_1_amd64.deb', 'a%2fescape.deb'), good + '\n' + good]) assert.throws(() => parseAptUris(text));
});

test('failed normal APT install never saves cache or creates an installed proof', t => {
  const f = fixture(t); f.planNow(); const original = f.run;
  const run = (binary, args, options) => { if (binary === '/usr/bin/sudo' && args.includes('install') && !args.includes('--print-uris') && !args.includes('--download-only')) throw Error('authored-install-failure'); return original(binary, args, options); };
  assert.throws(() => installAptTools({ state: f.state, ...f.options, run }));
  const record = JSON.parse(readFileSync(path.join(f.state, 'apt-state.json'))); assert.equal(record.phase, 'planned'); assert(!existsSync(path.join(f.state, 'cache-debs', f.item.filename)));
});

test('the sole optional recommendation policy binds both exact key and every APT request', t => {
  const base = fixture(t), browser = fixture(t); const defaultPlan = base.planNow();
  const browserPlan = planAptTools({ state: browser.state, packages: ['ffmpeg'], noInstallRecommends: true, ...browser.options });
  assert.equal(defaultPlan.profileKey, aptRequestProfileKey(['ffmpeg'], false)); assert.equal(browserPlan.profileKey, aptRequestProfileKey(['ffmpeg'], true));
  assert.notEqual(defaultPlan.profileKey, browserPlan.profileKey); assert.notEqual(defaultPlan.key, browserPlan.key);
  installAptTools({ state: browser.state, ...browser.options });
  for (const request of browser.trace.filter(x => x.args.includes('install'))) assert(request.args.includes('--no-install-recommends'));
  for (const request of base.trace.filter(x => x.args.includes('install'))) assert(!request.args.includes('--no-install-recommends'));
  assert.equal(JSON.parse(readFileSync(path.join(browser.state, 'apt-state.json'))).policy.noInstallRecommends, true);
  assert.equal(verifyFreshAptState(browser.state, browser.options).phase, 'installed');
});

test('recommendation policy drift and a replacement install policy fail before installation', t => {
  const f = fixture(t); f.planNow();
  assert.throws(() => installAptTools({ state: f.state, noInstallRecommends: true, ...f.options }), /original plan/);
  const filename = path.join(f.state, 'apt-state.json'), record = JSON.parse(readFileSync(filename));
  record.policy.noInstallRecommends = true; writeFileSync(filename, JSON.stringify(record));
  assert.throws(() => verifyFreshAptState(f.state, f.options)); assert.equal(aptDownloads(f).length, 0); assert.equal(f.installed, false);
  const invalid = fixture(t); assert.throws(() => planAptTools({ state: invalid.state, packages: ['ffmpeg'], noInstallRecommends: 'true', ...invalid.options }));
});

test('APT removal-required rejection fails during planning without silently rewriting the request', t => {
  const f = fixture(t), original = f.run;
  const run = (binary, args, options) => { if (args.includes('--print-uris')) { assert(args.includes('--no-remove')); throw Error('authored apt removal would be required'); } return original(binary, args, options); };
  assert.throws(() => planAptTools({ state: f.state, packages: ['ffmpeg'], ...f.options, run }), error => error.aptStage === 'resolveMs');
  assert(!existsSync(path.join(f.state, 'apt-state.json'))); assert.equal(f.installed, false);
});

test('APT-created plan lock and partial survive repeated resolution, extra debs never do', t => {
  const f = fixture(t), original = f.run;
  f.options.run = (binary, args, options) => {
    const result = original(binary, args, options);
    if (args.includes('--print-uris')) {
      const directory = args.find(arg => arg.startsWith('Dir::Cache::archives=')).slice('Dir::Cache::archives='.length);
      if (!existsSync(path.join(directory, 'partial'))) mkdirSync(path.join(directory, 'partial'), { mode: 0o700 });
      writeFileSync(path.join(directory, 'lock'), '');
    }
    return result;
  };
  f.planNow(); assert.equal(verifyFreshAptState(f.state, f.options).phase, 'planned');
  assert(existsSync(path.join(f.state, 'plan-archives', 'lock'))); assert(existsSync(path.join(f.state, 'plan-archives', 'partial')));
  writeFileSync(path.join(f.state, 'plan-archives', 'unexpected.deb'), f.payload);
  assert.throws(() => verifyFreshAptState(f.state, f.options), /only APT runtime entries/);
});

function realTransportFixture(t) {
  const f = fixture(t);
  const executable = path.join(f.root, 'authored-apt-command.mjs');
  writeFileSync(executable, `#!${process.execPath}\nimport {spawnSync} from 'node:child_process';\nimport path from 'node:path';\nconst args=process.argv.slice(2);\nif(args[0]==='--'){const r=spawnSync(args[1],args.slice(2),{encoding:'utf8',env:process.env});process.stdout.write(r.stdout??'');process.stderr.write(r.stderr??'');process.exit(r.status??1);}\nprocess.stderr.write('authored-private-tool-stderr\\n');\nif(args[0]==='--print-architecture')process.stdout.write('amd64\\n');\nelse if(args[0]==='--version')process.stdout.write('apt 2.8.3 (amd64)\\n');\nelse if(args.at(-1)==='update'){process.stdout.write('authored-private-update-stdout\\n');if(process.env.AUTHORED_APT_FAIL==='yes')process.exit(42);}\nelse if(args.includes('--print-uris'))process.stdout.write(${JSON.stringify(`'${f.item.uri}' ${f.item.filename} ${f.item.bytes} SHA256:${f.item.sha256}\n`)});\nelse process.exit(91);\n`);
  chmodSync(executable, 0o755); f.options.paths = { ...f.paths, apt: executable, dpkg: executable, sudo: executable };
  delete f.options.run;
  return f;
}

test('default real subprocess transport appends stdout and stderr only to the private mode-0600 log', t => {
  const f = realTransportFixture(t); f.planNow();
  const log = path.join(f.root, 'reader-private-build.log'); const contents = readFileSync(log, 'utf8');
  assert(contents.includes('authored-private-tool-stderr')); assert(contents.includes('authored-private-update-stdout')); assert(contents.includes('SHA256:'));
  assert.equal((lstatSync(log).mode & 0o777), 0o600);
});

test('default real subprocess failure retains original code, bounded detail and both outputs privately', t => {
  const f = realTransportFixture(t); f.env.AUTHORED_APT_FAIL = 'yes';
  assert.throws(() => f.planNow(), error => error.status === 42 && error.aptStage === 'updateMs');
  const contents = readFileSync(path.join(f.root, 'reader-private-build.log'), 'utf8');
  assert(contents.includes('authored-private-tool-stderr')); assert(contents.includes('authored-private-update-stdout')); assert(contents.includes('"status":42'));
  assert(!existsSync(path.join(f.state, 'apt-state.json')));
});

for (const kind of ['symlink', 'hardlink', 'permissions']) test(`private diagnostic log rejects ${kind} before a real tool executes`, t => {
  const f = realTransportFixture(t), original = path.join(f.root, 'other-private-log'); writeFileSync(original, 'authored-existing-log', { mode: 0o600 });
  const log = path.join(f.root, 'reader-private-build.log');
  if (kind === 'symlink') symlinkSync(original, log); else if (kind === 'hardlink') linkSync(original, log); else { writeFileSync(log, 'authored-existing-log'); chmodSync(log, 0o644); }
  assert.throws(() => f.planNow()); assert.equal(readFileSync(original, 'utf8'), 'authored-existing-log'); assert(!existsSync(path.join(f.state, 'apt-state.json')));
});

const mirrorUri = 'mirror+file:/etc/apt/apt-mirrors.txt';
const hostedMirrorBytes = Buffer.from('http://azure.archive.ubuntu.com/ubuntu/\tpriority:1\nhttps://archive.ubuntu.com/ubuntu/\tpriority:2\nhttps://security.ubuntu.com/ubuntu/\tpriority:3\n');
function mirrorFixture(t) {
  const f = fixture(t); writeFileSync(path.join(f.paths.config, 'apt-mirrors.txt'), hostedMirrorBytes);
  writeFileSync(path.join(f.paths.config, 'sources.list'), `deb ${mirrorUri} noble main\n`);
  f.item.uri = `${mirrorUri}/pool/main/a/authored/authored_1.0_amd64.deb`; return f;
}

test('hosted Ubuntu mirrorlist retains logical URI and exact per-job list snapshot independently of download key', t => {
  const f = mirrorFixture(t); const result = f.planNow(); const record = JSON.parse(readFileSync(path.join(f.state, 'apt-state.json')));
  assert.equal(record.plan[0].uri, f.item.uri); assert.equal(record.snapshot.configuration.mirrors[0].sha256, sha(hostedMirrorBytes));
  assert.equal(record.snapshot.configuration.mirrors[0].logical, mirrorUri); assert.equal(record.snapshot.configuration.mirrors[0].entries.length, 3);
  assert.equal(installAptTools({ state: f.state, ...f.options }).phase, 'installed');
  const other = mirrorFixture(t); writeFileSync(path.join(other.paths.config, 'apt-mirrors.txt'), hostedMirrorBytes.toString().replace('priority:1', 'priority:4'));
  assert.equal(result.key, other.planNow().key);
  writeFileSync(path.join(f.paths.config, 'apt-mirrors.txt'), hostedMirrorBytes.toString().replace('priority:1', 'priority:4'));
  assert.throws(() => verifyFreshAptState(f.state, f.options), /drifted/);
});

test('official metadata fields support priority and repeated architecture selectors without weakening origins', () => {
  const entries = parseUbuntuMirrorList(Buffer.from('# public metadata\nhttps://archive.ubuntu.com/ubuntu/\tpriority:1 arch:amd64 arch:all type:deb codename:noble suite:noble-updates component:main lang:en\n'));
  assert.equal(entries[0].tags.length, 8);
});
for (const attack of ['file:/srv/local/ubuntu/\n', 'ftp://archive.ubuntu.com/ubuntu/\n', 'https://private.invalid/ubuntu/\n', 'https://user:password@archive.ubuntu.com/ubuntu/\n', 'https://archive.ubuntu.com/ubuntu/?secret=x\n', 'https://archive.ubuntu.com/ubuntu/\ttrusted:yes\n', 'https://archive.ubuntu.com/other/\n']) test('unsafe mirrorlist entry is rejected before updating indexes', t => {
  const f = mirrorFixture(t); writeFileSync(path.join(f.paths.config, 'apt-mirrors.txt'), attack); assert.throws(() => f.planNow()); assert(!f.trace.some(x => x.args.includes('update')));
});
for (const kind of ['symlink', 'hardlink', 'other-path', 'other-transport']) test(`mirror source rejects ${kind} instead of rewriting global configuration`, t => {
  const f = mirrorFixture(t), file = path.join(f.paths.config, 'apt-mirrors.txt');
  if (kind === 'symlink' || kind === 'hardlink') {
    const target = path.join(f.root, 'outside-mirrors.txt'); writeFileSync(target, hostedMirrorBytes); unlinkSync(file);
    if (kind === 'symlink') symlinkSync(target, file); else linkSync(target, file);
  } else writeFileSync(path.join(f.paths.config, 'sources.list'), `deb ${kind === 'other-path' ? 'mirror+file:/etc/apt/other.txt' : 'mirror+https://archive.ubuntu.com/mirrors.txt'} noble main\n`);
  assert.throws(() => f.planNow()); assert(!f.trace.some(x => x.args.includes('update')));
});

test('logical mirror package paths require verified list and reject traversal and authority tricks', () => {
  const record = { logical: mirrorUri, sha256: sha(hostedMirrorBytes), entries: parseUbuntuMirrorList(hostedMirrorBytes) };
  const good = `'${mirrorUri}/pool/main/a/authored/authored_1.0_amd64.deb' authored_1.0_amd64.deb 3 SHA256:${'a'.repeat(64)}`;
  assert.throws(() => parseAptUris(good)); assert.equal(parseAptUris(good, { mirrors: [record] })[0].uri, `${mirrorUri}/pool/main/a/authored/authored_1.0_amd64.deb`);
  for (const malformed of [good.replace('/pool/', '/pool/../'), good.replace('/pool/', '/pool/%2e%2e/'), good.replace('/pool/', '/pool/%252f/'), good.replace('/pool/', '/pool//'), good.replace('apt-mirrors.txt/pool', 'apt-mirrors.txt.evil/pool')]) assert.throws(() => parseAptUris(malformed, { mirrors: [record] }));
});

function cliSchemaFailure(f, env = f.env) {
  const file = path.join(f.root, 'invalid-packages.json'); writeFileSync(file, '{"authored-private-schema-marker":');
  return spawnSync(process.execPath, [fileURLToPath(new URL('./apt-tools-cache.mjs', import.meta.url)), 'plan', '--state', f.state, '--packages-json', file], { env, encoding: 'utf8', timeout: 10_000 });
}

test('real CLI schema failure keeps bounded original stack private and exposes only finite public contract code', t => {
  const f = fixture(t), result = cliSchemaFailure(f); assert.equal(result.status, 1); assert.equal(result.stdout, '');
  assert.deepEqual(JSON.parse(result.stderr), { status: 'REJECTED', stage: 'CONTRACT', reason: 'Public APT cache preparation rejected' });
  assert(!result.stderr.includes(f.root)); assert(!result.stderr.includes('SyntaxError'));
  const log = readFileSync(path.join(f.root, 'reader-private-build.log'), 'utf8'); assert(log.includes('SyntaxError') && log.includes('APT helper contract failure')); assert(log.length < 35_000);
});

test('invalid job environment cannot cause CLI schema details to be written to an arbitrary supplied temp', t => {
  const f = fixture(t); const result = cliSchemaFailure(f, { ...f.env, GITHUB_REPOSITORY: 'untrusted/private' });
  assert.equal(result.status, 1); assert.equal(JSON.parse(result.stderr).stage, 'CONTRACT'); assert(!existsSync(path.join(f.root, 'reader-private-build.log')));
});

test('CLI contract diagnostics refuse a redirected private log', t => {
  const f = fixture(t), outside = path.join(f.root, 'other-private.log'); writeFileSync(outside, 'authored unchanged', { mode: 0o600 }); symlinkSync(outside, path.join(f.root, 'reader-private-build.log'));
  assert.equal(cliSchemaFailure(f).status, 1); assert.equal(readFileSync(outside, 'utf8'), 'authored unchanged');
});

test('private mode-0700 state ancestors stay private while cold and warm use separate traversable public archives', t => {
  const cold = fixture(t); chmodSync(cold.root, 0o700); cold.planNow();
  const result = installAptTools({ state: cold.state, ...cold.options }); assert.equal(result.cache.status, 'MISS');
  assert.equal(lstatSync(cold.root).mode & 0o777, 0o700); assert.equal(lstatSync(cold.state).mode & 0o777, 0o700);
  assert(cold.publicNamespaces.length === 1 && !existsSync(cold.publicNamespaces[0]));
  const warm = fixture(t); chmodSync(warm.root, 0o700); warm.planNow(); restore(warm, path.join(cold.state, 'cache-debs', cold.item.filename));
  assert.equal(installAptTools({ state: warm.state, ...warm.options }).cache.status, 'HIT');
  for (const f of [cold, warm]) {
    for (const call of f.trace.filter(call => call.args.includes('--download-only') || (call.args.includes('install') && !call.args.includes('--print-uris')))) {
      const archive = call.args.find(arg => arg.startsWith('Dir::Cache::archives=')).slice('Dir::Cache::archives='.length); assert(archive.startsWith(f.paths.publicTemp + path.sep)); assert(!archive.startsWith(f.root + path.sep));
      assert(!call.args.some(arg => /Sandbox::User=root/.test(arg)));
    }
    for (const chmod of f.trace.filter(call => call.binary === '/usr/bin/chmod')) assert(f.publicNamespaces.includes(chmod.args.at(-1)));
    assert.equal(lstatSync(f.root).mode & 0o777, 0o700); assert.equal(lstatSync(f.state).mode & 0o777, 0o700);
    assert(f.publicNamespaces.every(directory => !existsSync(directory)));
  }
});

test('downloaded files are sealed from verified bytes with root import permissions before actual install', t => {
  const f = fixture(t), original = f.run; let actualInstallVerified = false;
  f.options.run = (binary, args, options) => {
    if (args.includes('--download-only')) {
      const result = original(binary, args, options); const archive = args.find(arg => arg.startsWith('Dir::Cache::archives=')).slice('Dir::Cache::archives='.length); chmodSync(path.join(archive, f.item.filename), 0o666); return result;
    }
    if (binary === '/usr/bin/sudo' && args.includes('install') && !args.includes('--print-uris')) {
      const archive = args.find(arg => arg.startsWith('Dir::Cache::archives=')).slice('Dir::Cache::archives='.length), file = path.join(archive, f.item.filename);
      assert.equal(lstatSync(file).mode & 0o777, 0o644); assert.equal(lstatSync(file).uid, f.paths.rootUid); assert.equal(lstatSync(file).nlink, 1); assert.deepEqual(readFileSync(file), f.payload); actualInstallVerified = true;
    }
    return original(binary, args, options);
  };
  f.planNow(); const result = installAptTools({ state: f.state, ...f.options }); assert(actualInstallVerified); assert(Number.isInteger(result.timings.rootImportMs)); assert(Number.isInteger(result.timings.cleanupMs));
});

for (const corrupt of ['permissions', 'hardlink', 'same-size']) test(`final archive ${corrupt} fails root verification before installation`, t => {
  const f = fixture(t), original = f.run;
  f.options.run = (binary, args, options) => {
    const result = original(binary, args, options);
    if (args.includes('/usr/bin/install') && args.some(arg => arg.includes('root-import-'))) {
      const target = args.at(-1);
      if (corrupt === 'permissions') chmodSync(target, 0o666);
      else if (corrupt === 'hardlink') linkSync(target, path.join(f.root, 'authored-untrusted-alias'));
      else writeFileSync(target, Buffer.alloc(f.payload.length, 0x7a));
    }
    return result;
  };
  f.planNow(); assert.throws(() => installAptTools({ state: f.state, ...f.options }), error => error.aptStage === 'rootImportMs'); assert.equal(f.installed, false); assert(f.publicNamespaces.every(directory => !existsSync(directory)));
});

test('failed installation still cleans only its created public namespace and preserves the original error', t => {
  const f = fixture(t), original = f.run, failure = Error('authored original install failure'); chmodSync(f.root, 0o700);
  f.options.run = (binary, args, options) => { if (binary === '/usr/bin/sudo' && args.includes('install') && !args.includes('--print-uris') && !args.includes('--download-only')) throw failure; return original(binary, args, options); };
  f.planNow(); assert.throws(() => installAptTools({ state: f.state, ...f.options }), error => error === failure && error.aptStage === 'installMs');
  assert(f.publicNamespaces.every(directory => !existsSync(directory))); assert.equal(lstatSync(f.root).mode & 0o777, 0o700); assert.equal(JSON.parse(readFileSync(path.join(f.state, 'apt-state.json'))).phase, 'planned');
});

test('cleanup failure never saves an installed qualification after otherwise successful installation', t => {
  const f = fixture(t), original = f.run; f.options.run = (binary, args, options) => { if (args.includes('/usr/bin/rm')) throw Error('authored cleanup failure'); return original(binary, args, options); };
  f.planNow(); assert.throws(() => installAptTools({ state: f.state, ...f.options }), error => error.aptStage === 'cleanupMs');
  assert.equal(f.installed, true); assert.equal(JSON.parse(readFileSync(path.join(f.state, 'apt-state.json'))).phase, 'planned'); assert(!existsSync(path.join(f.state, 'cache-debs', f.item.filename)));
});

test('unowned or redirected mktemp output is never treated as a namespace to chmod or remove', t => {
  const f = fixture(t), original = f.run; const unrelated = path.join(f.paths.publicTemp, 'unrelated'); mkdirSync(unrelated); writeFileSync(path.join(unrelated, 'retained'), 'authored retained');
  f.options.run = (binary, args, options) => args.includes('/usr/bin/mktemp') ? unrelated + '\n' : original(binary, args, options);
  f.planNow(); assert.throws(() => installAptTools({ state: f.state, ...f.options })); assert.equal(readFileSync(path.join(unrelated, 'retained'), 'utf8'), 'authored retained'); assert(!f.trace.some(call => ['/usr/bin/rm', '/usr/bin/chmod'].includes(call.binary)));
});

test('identical public deb closure across independently fresh legal configurations uses the same exact key', t => {
  const cold = fixture(t), first = cold.planNow(); installAptTools({ state: cold.state, ...cold.options });
  const warm = fixture(t); writeFileSync(path.join(warm.paths.config, 'sources.list'), '# unrelated fresh VM configuration comment\ndeb http://archive.ubuntu.com/ubuntu noble main\n');
  writeFileSync(path.join(warm.paths.keyrings, 'ubuntu.gpg'), 'authored-rotated-public-keyring-accepted-by-fresh-update');
  const second = warm.planNow(); assert.equal(first.key, second.key); assert.equal(first.planSha256, second.planSha256);
  assert.notEqual(first.identityDigests.configurationSha256, second.identityDigests.configurationSha256);
  assert.equal(first.identityDigests.transportSha256, second.identityDigests.transportSha256);
  restore(warm, path.join(cold.state, 'cache-debs', cold.item.filename));
  assert.equal(installAptTools({ state: warm.state, ...warm.options }).cache.status, 'HIT');
  assert.equal(warm.trace.filter(call => call.args.includes('update')).length, 1);
  assert.equal(verifyFreshAptState(warm.state, warm.options).phase, 'installed');
  writeFileSync(path.join(warm.paths.config, 'sources.list'), 'deb http://archive.ubuntu.com/ubuntu noble-updates main\n');
  assert.throws(() => verifyFreshAptState(warm.state, warm.options), /drifted/);
});

test('an added public dependency changes the exact key even when the request profile is unchanged', t => {
  const base = fixture(t), changed = fixture(t); changed.plan.push({ ...changed.item, filename: 'additional_1.0_amd64.deb', uri: 'http://archive.ubuntu.com/ubuntu/pool/main/a/additional/additional_1.0_amd64.deb' });
  const old = base.planNow(), next = changed.planNow(); assert.equal(old.profileKey, next.profileKey); assert.notEqual(old.planSha256, next.planSha256); assert.notEqual(old.key, next.key);
});
