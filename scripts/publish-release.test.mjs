import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { releaseIdentity, releaseManifest, releaseMetadata } from './publish-release.mjs';

test('product tags preserve legacy Android and isolate desktop/extension latest', () => {
  assert.deepEqual(['mobile', 'desktop', 'extension'].map(product => {
    const { tag, latest } = releaseIdentity(product, '1.2.3'); return [tag, latest];
  }), [['v1.2.3', true], ['desktop/v1.2.3', false], ['extension/v1.2.3', false]]);
  for (const version of ['v1.2.3', '1.2', '1.2.3-beta', '01.2.3', '../main']) assert.throws(() => releaseIdentity('mobile', version));
  assert.throws(() => releaseIdentity('unknown', '1.2.3'));
});

test('release metadata binds actual bytes and distinct source/delivery; REST draft cannot change Latest', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'reader-publish-metadata-'));
  try {
    const asset = path.join(directory, 'reader-clipper-v1.2.3.zip'); writeFileSync(asset, 'Original synthetic archive');
    const input = { product: 'extension', version: '1.2.3', sourceSha: 'a'.repeat(40), publicSha: 'b'.repeat(40), assets: [asset] };
    const manifest = await releaseManifest(input), metadata = releaseMetadata(manifest, 'Original notes');
    assert.equal(manifest.source.commit, input.sourceSha); assert.equal(manifest.delivery.commit, input.publicSha);
    assert.equal(manifest.assets[0].sha256, createHash('sha256').update(readFileSync(asset)).digest('hex'));
    assert.equal(metadata.draft, true); assert.equal(metadata.make_latest, 'false'); assert.equal(metadata.target_commitish, input.publicSha);
    assert.equal(metadata.body, 'Original notes'); assert.equal(metadata.tag_name, 'extension/v1.2.3');
    await assert.rejects(releaseManifest({ ...input, sourceSha: 'main' }));
    await assert.rejects(releaseManifest({ ...input, assets: [asset, asset] }));
    await assert.rejects(releaseManifest({ ...input, product: 'mobile' }));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

function cliFixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'reader-publish-cli-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls.jsonl'), mode = path.join(dir, 'mode.txt'), state = path.join(dir, 'state');
  const git = path.join(dir, 'git'), gh = path.join(dir, 'gh');
  writeFileSync(git, '#!/usr/bin/env node\nif(process.argv[2]==="rev-parse")console.log("b".repeat(40));\n');
  writeFileSync(gh, `#!/usr/bin/env node
const fs=require('node:fs'),args=process.argv.slice(2);fs.appendFileSync(process.env.READER_TEST_GH_LOG,JSON.stringify(args)+'\\n');
const mode=fs.readFileSync(process.env.READER_TEST_MODE,'utf8'),endpoint=args[1],method=args.includes('--method')?args[args.indexOf('--method')+1]:'GET';
if(args[0]!=='api'){console.error('Unexpected non REST operation');process.exit(1);}
if(endpoint.includes('/commits/'))console.log(JSON.stringify({sha:'b'.repeat(40)}));
else if(method!=='GET'){console.error('Authored create failure');process.exit(1);}
else if(endpoint.includes('/releases/tags/')){console.error('HTTP 404');process.exit(1);}
else if(mode==='read-fail'){console.error('Authored read failure');process.exit(1);}
else console.log('[]');
`);
  chmodSync(git, 0o755); chmodSync(gh, 0o755); writeFileSync(mode, 'create-fail');
  const asset = path.join(dir, 'reader-clipper-v1.2.3.zip'), notes = path.join(dir, 'notes.md');
  execFileSync('python3', ['-c', "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w') as z:z.writestr('app.js','const authored = 42;')", asset]);
  writeFileSync(notes, 'Original synthetic notes.');
  const args = [new URL('./publish-release.mjs', import.meta.url).pathname, '--product', 'extension', '--version', '1.2.3', '--source-sha', 'a'.repeat(40), '--notes', notes, '--asset', asset];
  const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, READER_TEST_GH_LOG: log, READER_TEST_MODE: mode };
  const run = more => spawnSync(process.execPath, [...args, ...more], { env, encoding: 'utf8', timeout: 30000 });
  const calls = () => { try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
  return { dir, log, mode, state, asset, run, calls };
}

test('real CLI plan performs no GitHub call; failed REST create preserves exact staged scans and never publishes', t => {
  const f = cliFixture(t), plan = f.run([]); assert.equal(plan.status, 0, plan.stderr); assert.equal(JSON.parse(plan.stdout).mode, 'plan-only'); assert.equal(f.calls().length, 0);
  const delivery = f.run(['--delivery-sha', 'c'.repeat(40)]); assert.equal(delivery.status, 0, delivery.stderr);
  assert.equal(JSON.parse(delivery.stdout).manifest.delivery.commit, 'c'.repeat(40)); assert.equal(JSON.parse(delivery.stdout).publisherToolSha, 'b'.repeat(40));
  const failed = f.run(['--publish', '--state-dir', f.state]); assert.notEqual(failed.status, 0);
  assert(f.calls().some(args => args.includes('POST'))); assert(!f.calls().some(args => args.includes('PATCH')));
  const events = readFileSync(path.join(f.state, 'remote/journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert(events.some(row => row.action === 'CREATE' && row.status === 'UNCONFIRMED'));
  const reports = readdirSync(path.join(f.state, 'audits')).filter(name => name.endsWith('.report.json'));
  assert.equal(reports.length, 3); assert(reports.every(name => JSON.parse(readFileSync(path.join(f.state, 'audits', name))).status === 'PASS'));
  writeFileSync(f.log, '');
  const token = ['ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('');
  execFileSync('python3', ['-c', "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w') as z:z.writestr('app.js',sys.argv[2])", f.asset, token]);
  const blocked = f.run(['--publish', '--state-dir', path.join(f.dir, 'secret-state')]); assert.notEqual(blocked.status, 0); assert(!blocked.stderr.includes(token));
  assert(!f.calls().some(args => args.includes('POST') || args.includes('PATCH')), 'No mutation can precede the exact final privacy gate');
});

test('real CLI ordinary read failure resumes same original stage and audit reports without a second scan', t => {
  const f = cliFixture(t); writeFileSync(f.mode, 'read-fail');
  const first = f.run(['--publish', '--state-dir', f.state]); assert.notEqual(first.status, 0); assert(!f.calls().some(args => args.includes('POST')));
  const reports = readdirSync(path.join(f.state, 'audits')).filter(n => n.endsWith('.report.json')).map(name => ({ name, bytes: readFileSync(path.join(f.state, 'audits', name)) })); assert.equal(reports.length, 3);
  writeFileSync(f.mode, 'create-fail');
  const second = f.run(['--publish', '--state-dir', f.state]); assert.notEqual(second.status, 0);
  assert(f.calls().some(args => args.includes('POST'))); assert(!f.calls().some(args => args.includes('PATCH')));
  const events = readFileSync(path.join(f.state, 'audit-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(e => e.freshScannerInvoked), [true, true, true, false, false, false]);
  for (const row of reports) assert(readFileSync(path.join(f.state, 'audits', row.name)).equals(row.bytes));
  assert.equal(readdirSync(path.join(f.state, 'audits')).filter(n => n.endsWith('.report.json')).length, 3);
});
