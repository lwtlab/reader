import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { hostname } from 'node:os';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Readable, Writable } from 'node:stream';
import { createReleaseClient, uploadReleaseAsset } from './github-release-client.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
function fixture(t, options = {}) {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'reader-release-fixture-'));
  const clients = [];
  t.after(async () => { for (const client of clients) await client.close(); rmSync(dir, { recursive: true, force: true }); });
  const file = { name: 'reader.bin', bytes: 4, sha256: digest('test'), path: path.join(dir, 'reader.bin') };
  writeFileSync(file.path, 'test');
  const release = { id: 71, tag_name: 'desktop/v1.2.3', draft: true, prerelease: false,
    upload_url: 'https://uploads.github.com/repos/lwtlab/reader/releases/71/assets{?name,label}', assets: [], ...options.release };
  const state = { release, assets: [], calls: [], failures: 0, uploadCount: 0, ...options.state };
  const asset = (source = file, extra = {}) => ({ id: 101, name: source.name, state: 'uploaded', size: source.bytes, digest: `sha256:${source.sha256}`, ...extra });
  async function github(args, request = {}) {
    state.calls.push({ args, ...request });
    if (args[0] === 'auth') return 'fixture-token';
    const endpoint = args[1].split('?')[0], method = args[args.indexOf('--method') + 1];
    if (args.includes('--method')) {
      const body = JSON.parse(request.input);
      if (options.write) return options.write({ endpoint, method, body, state });
      if (method === 'POST') return JSON.stringify(state.release);
      if (method === 'PATCH') { Object.assign(state.release, body); return JSON.stringify(state.release); }
      if (method === 'DELETE') { state.assets = state.assets.filter(row => row.id !== Number(endpoint.split('/').at(-1))); return ''; }
    }
    if (state.failures-- > 0) throw Object.assign(new Error('transient EOF'), { code: 'ECONNRESET' });
    if (options.read) { const result = options.read({ endpoint, args, state }); if (result !== undefined) return result; }
    if (endpoint.includes('/releases/tags/')) { if (state.tag404) { const error = new Error('GitHub HTTP 404'); error.status = 404; throw error; } return JSON.stringify(state.release); }
    if (endpoint.endsWith('/releases')) return JSON.stringify(state.release ? [state.release] : []);
    if (endpoint.endsWith('/assets')) return JSON.stringify(state.assets);
    if (endpoint.endsWith('/releases/71')) return JSON.stringify(state.release);
    throw new Error(`Unexpected fixture read ${endpoint}`);
  }
  async function upload({ url, file: source, token, timeout }) {
    assert.equal(url.hostname, 'uploads.github.com'); assert.equal(url.pathname, '/repos/lwtlab/reader/releases/71/assets');
    assert.equal(token, undefined); assert.equal(timeout, 600_000); state.uploadCount++;
    if (options.upload) return options.upload({ state, asset, source });
    const result = asset(source); state.assets.push(result); return result;
  }
  const parameters = { stateDir: path.join(dir, 'ledger'), identity: { purpose: 'authored-fixture' }, files: [file], github, upload };
  const open = () => { const client = createReleaseClient(parameters); clients.push(client); return client; };
  return { state, file, asset, open, parameters, dir, github };
}

test('resolve ignores embedded assets and uses independent full asset endpoint', async t => {
  const f = fixture(t, { release: { assets: [{ name: 'stale' }] } }); f.state.assets = [f.asset()];
  const c = f.open(), release = await c.resolve('desktop/v1.2.3'); assert.deepEqual(release.assets, f.state.assets);
  assert.ok(f.state.calls.every(call => call.timeout === 45_000));
  assert.ok(f.state.calls.every(call => call.args.includes('Cache-Control: no-cache')));
});
test('404 tag lookup discovers a draft through release list', async t => {
  const f = fixture(t, { state: { tag404: true } }); assert.equal((await f.open().resolve('desktop/v1.2.3')).id, 71);
});
test('explicit release ID never looks up tag', async t => {
  const f = fixture(t); await f.open().resolve('desktop/v1.2.3', { releaseId: 71 });
  assert.ok(!f.state.calls.some(call => call.args[1].includes('/tags/')));
});
test('GET retries only three fresh nonces', async t => {
  const f = fixture(t, { state: { failures: 9 } }); await assert.rejects(f.open().resolve('desktop/v1.2.3'), /read unavailable/);
  assert.equal(f.state.calls.length, 3); assert.equal(new Set(f.state.calls.map(call => call.args[1])).size, 3);
});
test('duplicate remote asset names and repeated page IDs fail closed', async t => {
  const f = fixture(t); f.state.assets = [f.asset(), f.asset(f.file, { id: 102 })];
  await assert.rejects(f.open().resolve('desktop/v1.2.3'), /Duplicate remote asset/);
});
test('full 100-item pages continue; repeated page rejected', async t => {
  const f = fixture(t); f.state.assets = Array.from({ length: 100 }, (_, n) => f.asset(f.file, { id: n + 1, name: `file-${n}` }));
  await assert.rejects(f.open().resolve('desktop/v1.2.3'), /Repeated GitHub page/);
});
test('starter is returned for explicit diagnosis without automatic deletion', async t => {
  const f = fixture(t); f.state.assets = [f.asset(f.file, { state: 'starter', digest: null })];
  assert.equal((await f.open().resolve('desktop/v1.2.3')).assets[0].state, 'starter');
  assert.equal(f.state.calls.filter(call => call.args.includes('--method')).length, 0);
});
test('state directory has one exclusive owner and pins original input digest', async t => {
  const f = fixture(t), c = f.open(); assert.throws(() => createReleaseClient(f.parameters), /owner is alive/);
  await c.close(); assert.throws(() => createReleaseClient({ ...f.parameters, identity: { different: true } }), /identity\/files changed/);
});
test('upload uses fixed release ID and verifies exact bytes; existing asset reused', async t => {
  const f = fixture(t), c = f.open(), release = await c.resolve('desktop/v1.2.3');
  await c.upload(release, f.file); await c.upload(release, f.file); assert.equal(f.state.uploadCount, 1);
  assert.ok(!f.state.calls.some(call => call.args[0] === 'release'));
  const rows = readFileSync(c.journalPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.filter(row => row.status === 'STARTED').length, 1);
  assert.equal(rows.filter(row => row.status === 'CONFIRMED').length, 1);
});
test('unknown upload blocks all writes in same session, preserves failed history', async t => {
  const f = fixture(t, { upload: () => { throw new Error('connection lost'); } }), c = f.open(), release = await c.resolve('desktop/v1.2.3');
  await assert.rejects(c.upload(release, f.file), /unconfirmed/);
  await assert.rejects(c.patch(release, { draft: false, make_latest: 'false' }), /writes blocked/);
  assert.equal(f.state.uploadCount, 1); assert.match(readFileSync(c.journalPath, 'utf8'), /UNCONFIRMED/);
});
test('new session closes previous settled unknown by fresh exact remote bytes', async t => {
  const f = fixture(t, { upload: ({ state, asset }) => { state.assets.push(asset()); throw new Error('response lost'); } });
  const first = f.open(), release = await first.resolve('desktop/v1.2.3'); await assert.rejects(first.upload(release, f.file)); await first.close();
  const second = f.open(); await second.resolve('desktop/v1.2.3'); await second.upload(release, f.file);
  assert.equal(f.state.uploadCount, 1); assert.match(readFileSync(second.journalPath, 'utf8'), /EXACT_REMOTE_BYTES/);
});
test('settled failed absent upload may resume in a new session only', async t => {
  let fail = true;
  const f = fixture(t, { upload: ({ state, asset }) => { if (fail) { fail = false; throw new Error('failure'); } const row = asset(); state.assets.push(row); return row; } });
  const first = f.open(), release = await first.resolve('desktop/v1.2.3'); await assert.rejects(first.upload(release, f.file)); await first.close();
  const second = f.open(); await second.resolve('desktop/v1.2.3'); await second.upload(release, f.file); assert.equal(f.state.uploadCount, 2);
});
test('explicit starter cleanup requires prior owned settled failure and preserves uploaded bytes', async t => {
  const f = fixture(t, { upload: ({ state, asset }) => { state.assets.push(asset(undefined, { state: 'starter', digest: null, created_at: new Date().toISOString() })); throw new Error('failure'); } });
  const first = f.open(), release = await first.resolve('desktop/v1.2.3'); await assert.rejects(first.upload(release, f.file)); await first.close();
  const second = f.open(); const observed = await second.resolve('desktop/v1.2.3'); await second.cleanupStarter(observed, 101, [f.file]); assert.deepEqual(f.state.assets, []);
});
test('unowned starter and completed uploads cannot be deleted', async t => {
  const f = fixture(t); f.state.assets = [f.asset(f.file, { state: 'starter', digest: null, created_at: new Date().toISOString() })];
  const c = f.open(), release = await c.resolve('desktop/v1.2.3'); await assert.rejects(c.cleanupStarter(release, 101), /not a settled failed upload/);
  f.state.assets = [f.asset()]; await assert.rejects(c.cleanupStarter(release, 101), /Only an incomplete starter/);
});
test('create and patch use stdin JSON and REST IDs; no automatic write retry', async t => {
  const f = fixture(t, { read: ({ endpoint }) => endpoint.includes('/tags/') ? null : endpoint.endsWith('/releases') ? '[]' : undefined }), c = f.open(); await c.resolve('desktop/v1.2.3');
  await c.create({ tag_name: 'desktop/v1.2.3', draft: true, make_latest: 'false' });
  await c.patch(f.state.release, { draft: false, make_latest: 'false' });
  const writes = f.state.calls.filter(call => call.args.includes('--method'));
  assert.equal(writes.length, 2); assert.equal(writes[1].args[1], 'repos/lwtlab/reader/releases/71');
  assert.ok(writes.every(call => call.args.includes('--input') && call.args.includes('-') && typeof call.input === 'string'));
});
test('published immutable payload is reusable but missing asset cannot be uploaded', async t => {
  const f = fixture(t, { release: { draft: false } }), c = f.open(), release = await c.resolve('desktop/v1.2.3');
  await assert.rejects(c.upload(release, f.file), /Published archives/); f.state.assets = [f.asset()]; await c.upload(release, f.file); assert.equal(f.state.uploadCount, 0);
});
test('upload rejects wrong official URL/source hash before token acquisition', async t => {
  const f = fixture(t, { release: { upload_url: 'https://example.invalid/repos/lwtlab/reader/releases/71/assets' } }); const c = f.open(), release = await c.resolve('desktop/v1.2.3');
  await assert.rejects(c.upload(release, f.file)); assert.ok(!f.state.calls.some(call => call.args[0] === 'auth'));
});
test('truncated journal cannot silently discard failure history', async t => {
  const f = fixture(t), c = f.open(); await c.close(); writeFileSync(c.journalPath, '{'); assert.throws(() => f.open(), /Truncated journal/);
});
test('download validates original UTF8 bytes and public commit exact SHA', async t => {
  const commit = 'a'.repeat(40), f = fixture(t, { read: ({ endpoint }) => endpoint.includes('/commits/') ? JSON.stringify({ sha: commit }) : endpoint.endsWith('/assets/101') ? 'test' : undefined });
  const c = f.open(); assert.equal(await c.publicCommit(commit), commit); assert.deepEqual(await c.download(f.asset()), Buffer.from('test'));
});
test('authenticated feed replacement deletes exact old ID once then uploads by ID', async t => {
  const f = fixture(t, { release: { draft: false } }); f.file.name = 'latest.yml'; f.parameters.files = [f.file];
  const old = f.asset(f.file, { digest: `sha256:${digest('old!')}` }); f.state.assets = [old];
  const c = f.open(), release = await c.resolve('desktop/v1.2.3'); await c.replace(release, f.file, old);
  assert.equal(f.state.uploadCount, 1); assert.equal(f.state.calls.filter(call => call.args.includes('DELETE')).length, 1);
});

test('archive-first read cannot reconcile a stable upload or authorize stable writes', async t => {
  const f = fixture(t, { release: { tag_name: 'desktop-stable', draft: false }, upload: ({ state, asset }) => { state.assets.push(asset()); throw new Error('response lost'); } });
  f.parameters.tag = 'desktop-stable';
  const first = f.open(), stable = await first.resolve('desktop-stable'); await assert.rejects(first.upload(stable, f.file)); await first.close();
  const original = f.parameters.github;
  f.parameters.github = async (args, options) => {
    if (args[1]?.includes('/tags/desktop%2Fv1.2.3')) return JSON.stringify({ ...stable, id: 72, tag_name: 'desktop/v1.2.3' });
    if (args[1]?.includes('/releases/72/assets')) return JSON.stringify([f.asset()]);
    return original(args, options);
  };
  const second = f.open(); await second.resolve('desktop/v1.2.3');
  assert.ok(!readFileSync(second.journalPath, 'utf8').includes('EXACT_REMOTE_BYTES'));
  await assert.rejects(second.patch(stable, { draft: false, make_latest: 'false' }), /Resolve the intended release ID/);
  await second.resolve('desktop-stable'); assert.match(readFileSync(second.journalPath, 'utf8'), /EXACT_REMOTE_BYTES/);
});
test('only a mobile version tag may become Latest', async t => {
  const f = fixture(t), c = f.open(), release = await c.resolve('desktop/v1.2.3');
  await assert.rejects(c.patch(release, { draft: false, make_latest: 'true' }), /Only a mobile/);
  await c.close();
  const m = fixture(t, { release: { tag_name: 'v1.2.3' } }), mobile = m.open(), target = await mobile.resolve('v1.2.3');
  await mobile.patch(target, { draft: false, make_latest: 'true' });
});
test('published stable accepts a reviewed new immutable payload', async t => {
  const f = fixture(t, { release: { tag_name: 'desktop-stable', draft: false } }), c = f.open(), release = await c.resolve('desktop-stable');
  await c.upload(release, f.file); assert.equal(f.state.uploadCount, 1);
});
test('custom github without explicit upload cannot touch native network or acquire token', async t => {
  const f = fixture(t); f.parameters.upload = undefined; const c = f.open(), release = await c.resolve('desktop/v1.2.3');
  await assert.rejects(c.upload(release, f.file), /explicit upload transport/);
  assert.ok(!f.state.calls.some(call => call.args[0] === 'auth'));
});
test('binary asset download preserves non-UTF8 bytes and fresh nonce read bounds', async t => {
  const bytes = Buffer.from([255, 0, 192, 128]); let attempts = 0;
  const f = fixture(t, { read: ({ endpoint, args }) => {
    if (endpoint.endsWith('/assets/101')) { attempts++; assert.ok(args[1].includes('_reader_nonce=')); if (attempts < 3) throw Object.assign(new Error('EOF'), { code: 'ECONNRESET' }); return bytes; }
  } });
  const c = f.open(); assert.deepEqual(await c.download(f.asset(undefined, { digest: `sha256:${digest(bytes)}` })), bytes); assert.equal(attempts, 3);
  assert.ok(f.state.calls.every(call => call.encoding === null));
});
test('feed deletion confirmed before a later upload failure can resume without second delete', async t => {
  let fail = true;
  const f = fixture(t, { release: { tag_name: 'desktop-stable', draft: false }, upload: ({ state, asset, source }) => { if (fail) { fail = false; throw new Error('socket'); } const row = asset(source); state.assets.push(row); return row; } });
  f.file.name = 'latest.yml'; f.parameters.files = [f.file]; const old = f.asset(f.file, { digest: `sha256:${digest('old!')}` }); f.state.assets = [old];
  const first = f.open(), release = await first.resolve('desktop-stable'); await assert.rejects(first.replace(release, f.file, old)); await first.close();
  const second = f.open(); await second.resolve('desktop-stable'); await second.replace(release, f.file, old);
  assert.equal(f.state.calls.filter(call => call.args.includes('DELETE')).length, 1); assert.equal(f.state.uploadCount, 2);
});


test('hard-exited same-host owner can be recovered; original lock retained', async t => {
  const f = fixture(t);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const {createReleaseClient} = await import(process.argv[1]);
    createReleaseClient(JSON.parse(process.argv[2]));
    process.exit(0);
  `, new URL('./github-release-client.mjs', import.meta.url).href, JSON.stringify({ stateDir: f.parameters.stateDir, identity: f.parameters.identity, files: [f.file] })], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const client = f.open(); await client.resolve('desktop/v1.2.3');
  assert.match(readFileSync(client.journalPath, 'utf8'), /OWNER_RECOVERED/);
});
test('cross-host owner cannot be stolen by age or missing local PID', async t => {
  const f = fixture(t), c = f.open(); await c.close();
  writeFileSync(path.join(f.parameters.stateDir, 'owner.lock'), JSON.stringify({ pid: 2147483647, hostname: `${hostname()}-other`, session: 'authored-other-owner' }));
  assert.throws(() => f.open(), /another host/);
});


test('native HTTPS stream sends exact source bytes with fixed length and no redirect/retry', async t => {
  const f = fixture(t); let calls = 0, uploaded = Buffer.alloc(0);
  const result = await uploadReleaseAsset({ url: 'https://uploads.github.com/repos/lwtlab/reader/releases/71/assets?name=reader.bin', file: f.file, token: 'authored-token', requestFactory: (url, options, receive) => {
    calls++; assert.equal(options.agent, false); assert.equal(options.method, 'POST'); assert.equal(options.headers['Content-Length'], 4);
    return new Writable({ write(chunk, _, callback) { uploaded = Buffer.concat([uploaded, chunk]); callback(); }, final(callback) {
      const response = Readable.from([JSON.stringify(f.asset())]); response.statusCode = 201; receive(response); callback();
    } });
  } });
  assert.equal(result.id, 101); assert.deepEqual(uploaded, Buffer.from('test')); assert.equal(calls, 1);
});
test('native upload rejects redirected response and waits for owned streams to close', async t => {
  const f = fixture(t); let calls = 0, closed = false;
  await assert.rejects(uploadReleaseAsset({ url: 'https://uploads.github.com/repos/lwtlab/reader/releases/71/assets?name=reader.bin', file: f.file, token: 'authored-token', requestFactory: (_, __, receive) => {
    calls++; const request = new Writable({ write(chunk, encoding, callback) { callback(); }, final(callback) {
      const response = Readable.from(['{}']); response.statusCode = 302; receive(response); callback();
    } }); request.on('close', () => { closed = true; }); return request;
  } }), /not confirmed/);
  assert.equal(calls, 1); assert.equal(closed, true);
});
test('native upload deadline destroys owned stream/request before returning failure', async t => {
  const f = fixture(t); let closed = false;
  await assert.rejects(uploadReleaseAsset({ url: 'https://uploads.github.com/repos/lwtlab/reader/releases/71/assets?name=reader.bin', file: f.file, token: 'authored-token', timeout: 10, requestFactory: () => {
    const request = new Writable({ autoDestroy: false, write(chunk, encoding, callback) { callback(); } });
    request.on('close', () => { closed = true; }); return request;
  } }), /not confirmed/);
  assert.equal(closed, true);
});


test('first signed feed on draft or published stable uploads without deleting', async t => {
  const f = fixture(t, { release: { tag_name: 'desktop-stable', draft: false } }); f.file.name = 'latest.yml'; f.parameters.files = [f.file];
  const c = f.open(), release = await c.resolve('desktop-stable'); await c.replace(release, f.file, undefined);
  assert.equal(f.state.uploadCount, 1); assert.equal(f.state.calls.filter(call => call.args.includes('DELETE')).length, 0);
});
test('an old caller snapshot with a now-missing feed requires owned DELETE history', async t => {
  const f = fixture(t, { release: { tag_name: 'desktop-stable', draft: false } }); f.file.name = 'latest.yml'; f.parameters.files = [f.file];
  const old = f.asset(f.file, { digest: `sha256:${digest('old!')}` }); f.state.assets = [old];
  const c = f.open(), release = await c.resolve('desktop-stable'); f.state.assets = [];
  await assert.rejects(c.replace(release, f.file, old), /no authenticated replacement journal/); assert.equal(f.state.uploadCount, 0);
});

test('state root itself rejects a symlink while selected ancestor aliases canonicalize', async t => {
  const f = fixture(t), target = path.join(f.dir, 'real-ledger'); mkdirSync(target);
  symlinkSync(target, f.parameters.stateDir, 'junction');
  assert.throws(() => f.open(), /State root must be a real directory/);
  rmSync(f.parameters.stateDir);
  const alias = path.join(f.dir, 'alias'); symlinkSync(f.dir, alias, 'junction');
  f.parameters.stateDir = path.join(alias, 'canonical-ledger'); const c = f.open();
  assert.equal(path.dirname(c.journalPath), path.join(f.dir, 'canonical-ledger'));
});
test('journal symlink cannot modify an outside file', async t => {
  const f = fixture(t); mkdirSync(f.parameters.stateDir); const outside = path.join(f.dir, 'outside.json'); writeFileSync(outside, 'original');
  try { symlinkSync(outside, path.join(f.parameters.stateDir, 'journal.jsonl'), 'file'); }
  catch (error) { if (error.code === 'EPERM') { t.skip('File symlinks unavailable to this user'); return; } throw error; }
  assert.throws(() => f.open(), /Journal must be a regular file/); assert.equal(readFileSync(outside, 'utf8'), 'original');
});
test('journal and lock special files reject before blocking read/open', async t => {
  const f = fixture(t); mkdirSync(f.parameters.stateDir); const journal = path.join(f.parameters.stateDir, 'journal.jsonl'); mkdirSync(journal);
  assert.throws(() => f.open(), /Journal must be a regular file/); rmSync(journal, { recursive: true });
  const lock = path.join(f.parameters.stateDir, 'owner.lock'); mkdirSync(lock);
  assert.throws(() => f.open(), /State file must be a regular file/);
});
test('bound release ID persists across clients and explicit different ID is rejected without GET', async t => {
  const f = fixture(t), first = f.open(); await first.resolve('desktop/v1.2.3'); await first.close(); f.state.calls = [];
  const second = f.open(); await second.resolve('desktop/v1.2.3');
  assert.ok(f.state.calls[0].args[1].includes('/releases/71?')); assert.ok(!f.state.calls.some(row => row.args[1].includes('/tags/')));
  const count = f.state.calls.length; await assert.rejects(second.resolve('desktop/v1.2.3', { releaseId: 72 }), /durable binding/); assert.equal(f.state.calls.length, count);
});
test('create binds response ID durably before a failed asset GET, then resumes by ID', async t => {
  let created = false, failAssets = true;
  const f = fixture(t, { read: ({ endpoint }) => {
    if (endpoint.includes('/tags/')) return null;
    if (endpoint.endsWith('/releases')) return JSON.stringify(created ? [f.state.release] : []);
    if (endpoint.endsWith('/assets') && failAssets) throw new Error('asset GET failed');
  }, write: ({ method, state }) => { assert.equal(method, 'POST'); created = true; return JSON.stringify(state.release); } });
  const first = f.open(); await first.resolve('desktop/v1.2.3');
  await assert.rejects(first.create({ tag_name: 'desktop/v1.2.3', draft: true, make_latest: 'false' }), /unconfirmed/);
  assert.match(readFileSync(first.journalPath, 'utf8'), /RELEASE_BOUND/); await first.close(); failAssets = false; f.state.calls = [];
  const second = f.open(); await second.resolve('desktop/v1.2.3');
  assert.ok(f.state.calls[0].args[1].includes('/releases/71?')); assert.ok(!f.state.calls.some(row => row.args.includes('--method')));
});

test('a separate process records the release ID for a later invocation', async t => {
  const f = fixture(t);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const {createReleaseClient} = await import(process.argv[1]);
    const parameters = JSON.parse(process.argv[2]), release = JSON.parse(process.argv[3]);
    parameters.github = async args => JSON.stringify(args[1].includes('/assets?') ? [] : release);
    const client = createReleaseClient(parameters);
    await client.resolve(release.tag_name); await client.close();
  `, new URL('./github-release-client.mjs', import.meta.url).href, JSON.stringify({ stateDir: f.parameters.stateDir, identity: f.parameters.identity, files: [f.file] }), JSON.stringify(f.state.release)], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  await f.open().resolve('desktop/v1.2.3'); assert.ok(f.state.calls[0].args[1].includes('/releases/71?'));
});
test('FIFO journal and owner lock reject without opening or blocking', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t); mkdirSync(f.parameters.stateDir);
  for (const name of ['journal.jsonl', 'owner.lock']) {
    const target = path.join(f.parameters.stateDir, name);
    const made = spawnSync('mkfifo', [target], { encoding: 'utf8' }); assert.equal(made.status, 0, made.stderr);
    assert.throws(() => f.open(), /regular file/); rmSync(target);
  }
});


test('CLI-like decimal ID strings normalize while ambiguous IDs reject before reading', async t => {
  const f = fixture(t), c = f.open(); await c.resolve('desktop/v1.2.3', { releaseId: '71' });
  await c.resolve('desktop/v1.2.3', { releaseId: '71' });
  for (const releaseId of ['071', '0', '1.0', '', '9007199254740992', ' 71']) {
    const count = f.state.calls.length; await assert.rejects(c.resolve('desktop/v1.2.3', { releaseId })); assert.equal(f.state.calls.length, count);
  }
});


test('safe HTTP/TLS classification survives unconfirmed writes without secret diagnostics', async t => {
  for (const diagnostic of [{ status: 408 }, { code: 'ERR_SSL_SSLV3_ALERT_BAD_RECORD_MAC' }, { code: 'not-a-safe-code https://authored-token.invalid', status: 700 }]) {
    const f = fixture(t, { upload: () => { throw Object.assign(new Error('authored-token secret body Authorization: authored-token'), diagnostic); } });
    const c = f.open(), release = await c.resolve('desktop/v1.2.3');
    await assert.rejects(c.upload(release, f.file), error => {
      assert.ok(!error.message.includes('authored-token')); return true;
    });
    const text = readFileSync(c.journalPath, 'utf8'), row = text.trim().split('\n').map(JSON.parse).find(event => event.status === 'UNCONFIRMED');
    assert.ok(!text.includes('authored-token')); assert.ok(!text.includes('Authorization'));
    assert.equal(row.httpStatus, diagnostic.status === 408 ? 408 : undefined);
    assert.equal(row.errorCode, diagnostic.code?.startsWith('ERR_SSL_') ? diagnostic.code : undefined);
  }
});

test('only transient network/502-504 reads retry; parse/local/buffer/auth errors stay single-attempt and private', async t => {
  for (const failure of [Object.assign(new Error('authored-token'), { status: 503 }), Object.assign(new Error('authored-token'), { status: 401 }), Object.assign(new Error('authored-token'), { status: 403, code: 'ECONNRESET' }), Object.assign(new Error('authored-token'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), new Error('authored-token')]) {
    const f = fixture(t, { read: () => { throw failure; } }); const c = f.open(); await assert.rejects(c.resolve('desktop/v1.2.3'));
    assert.equal(f.state.calls.length, failure.status === 503 ? 3 : 1);
    const log = readFileSync(c.journalPath, 'utf8'); assert.match(log, /READ_FAILURE/); assert.ok(!log.includes('authored-token'));
  }
  const f = fixture(t, { read: () => '{invalid authored-token' }), c = f.open(); await assert.rejects(c.resolve('desktop/v1.2.3'), /Invalid metadata JSON/);
  assert.equal(f.state.calls.length, 1); assert.match(readFileSync(c.journalPath, 'utf8'), /METADATA_JSON/);
});
test('download bounds precede GET; buffering follows expected size and bad returned bytes do not retry', async t => {
  const f = fixture(t, { read: () => Buffer.from('wrong') }), c = f.open();
  await assert.rejects(c.download(f.asset(undefined, { size: 21 * 1024 * 1024 })), /bound/); assert.equal(f.state.calls.length, 0);
  await assert.rejects(c.download(f.asset(), { maxBytes: 3 }), /bound/); assert.equal(f.state.calls.length, 0);
  await assert.rejects(c.download(f.asset()), /length differs/); assert.equal(f.state.calls.length, 1);
  assert.equal(f.state.calls[0].maxBuffer, f.file.bytes + 64 * 1024);
  const rows = readFileSync(c.journalPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.filter(row => row.kind === 'READ_FAILURE' && row.phase === 'ASSET_VALIDATION').length, 3);
});
test('hard-exited upload without UNCONFIRMED can explicitly clean only its exact observed starter', async t => {
  const f = fixture(t), saved = path.join(f.dir, 'starter.json');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const {createReleaseClient} = await import(process.argv[1]); const {writeFileSync} = await import('node:fs');
    const parameters = JSON.parse(process.argv[2]), release = JSON.parse(process.argv[3]), saved = process.argv[4];
    parameters.github = async args => JSON.stringify(args[1].includes('/assets?') ? [] : release);
    parameters.upload = async () => { writeFileSync(saved, JSON.stringify({id:101,name:parameters.files[0].name,state:'starter',size:parameters.files[0].bytes,digest:null,created_at:new Date().toISOString()})); process.exit(0); };
    const client = createReleaseClient(parameters); const current = await client.resolve(release.tag_name); await client.upload(current, parameters.files[0]);
  `, new URL('./github-release-client.mjs', import.meta.url).href, JSON.stringify({ stateDir: f.parameters.stateDir, identity: f.parameters.identity, files: [f.file] }), JSON.stringify(f.state.release), saved], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr); f.state.assets = [JSON.parse(readFileSync(saved, 'utf8'))];
  const c = f.open(), current = await c.resolve('desktop/v1.2.3');
  assert.ok(!readFileSync(c.journalPath, 'utf8').includes('UNCONFIRMED')); await c.cleanupStarter(current, '101'); assert.deepEqual(f.state.assets, []);
});
test('PATCH failures before/after server application resume only in a new session with old or desired exact state', async t => {
  for (const applied of [false, true]) {
    let firstWrite = true, writes = 0;
    const f = fixture(t, { write: ({ method, body, state }) => {
      assert.equal(method, 'PATCH'); writes++;
      if (firstWrite) { firstWrite = false; if (applied) Object.assign(state.release, body); throw Object.assign(new Error('lost PATCH'), { status: 503 }); }
      Object.assign(state.release, body); return JSON.stringify(state.release);
    } });
    const first = f.open(), release = await first.resolve('desktop/v1.2.3'); await assert.rejects(first.patch(release, { draft: false, make_latest: 'false' }));
    await assert.rejects(first.patch(release, { draft: false, make_latest: 'false' })); assert.equal(writes, 1); await first.close();
    const next = f.open(), current = await next.resolve('desktop/v1.2.3');
    if (!applied) await next.patch(current, { draft: false, make_latest: 'false' });
    assert.equal(writes, applied ? 1 : 2); const log = readFileSync(next.journalPath, 'utf8'); assert.match(log, /UNCONFIRMED/);
    assert.ok(log.includes(applied ? 'EXACT_RELEASE' : 'KNOWN_NOT_APPLIED'));
  }
});
test('DELETE failures before/after application preserve old failure and resume the authenticated feed without duplicate deletion', async t => {
  for (const applied of [false, true]) {
    let firstDelete = true, deletes = 0;
    const f = fixture(t, { release: { tag_name: 'desktop-stable', draft: false }, write: ({ method, endpoint, state }) => {
      assert.equal(method, 'DELETE'); deletes++;
      if (firstDelete) { firstDelete = false; if (applied) state.assets = []; throw Object.assign(new Error('lost DELETE'), { code: 'ECONNRESET' }); }
      state.assets = state.assets.filter(row => row.id !== Number(endpoint.split('/').at(-1))); return '';
    } });
    f.file.name = 'latest.yml'; f.parameters.files = [f.file]; const old = f.asset(f.file, { digest: `sha256:${digest('old!')}` }); f.state.assets = [old];
    const first = f.open(), release = await first.resolve('desktop-stable'); await assert.rejects(first.replace(release, f.file, old)); await first.close();
    const next = f.open(), current = await next.resolve('desktop-stable'); await next.replace(current, f.file, current.assets[0]);
    assert.equal(deletes, applied ? 1 : 2); assert.equal(f.state.uploadCount, 1); const log = readFileSync(next.journalPath, 'utf8'); assert.match(log, /UNCONFIRMED/);
    assert.ok(log.includes(applied ? 'ASSET_ABSENT' : 'KNOWN_NOT_APPLIED'));
  }
});
test('unconfirmed PATCH or DELETE refuses unrelated drift rather than treating it as not applied', async t => {
  for (const action of ['PATCH', 'DELETE']) {
    const f = fixture(t, { write: () => { throw Object.assign(new Error('failed write'), { code: 'ECONNRESET' }); } });
    f.file.name = 'latest.yml'; f.parameters.files = [f.file]; const old = f.asset(f.file, { digest: `sha256:${digest('old!')}` }); f.state.assets = [old];
    const first = f.open(), release = await first.resolve('desktop/v1.2.3');
    await assert.rejects(action === 'PATCH' ? first.patch(release, { draft: false, make_latest: 'false' }) : first.replace(release, f.file, old)); await first.close();
    if (action === 'PATCH') f.state.release.name = 'unrelated-drift'; else f.state.assets[0] = { ...old, digest: `sha256:${digest('drift')}` };
    await assert.rejects(f.open().resolve('desktop/v1.2.3'), /Historical unknown write not closed/);
  }
});
