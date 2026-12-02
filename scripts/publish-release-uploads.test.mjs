import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { createReleaseClient } from './github-release-client.mjs';
import { publishStagedRelease, releaseManifest } from './publish-release.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
};
async function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'reader-publish-transfer-'));
  const clients = [];
  t.after(async () => { for (const client of clients) await client.close(); rmSync(root, { recursive: true, force: true }); });
  const original = path.join(root, 'original'), staged = path.join(root, 'staged');
  mkdirSync(original); mkdirSync(staged);
  const names = ['Reader-1.2.3-linux-x64-core.zip', 'Reader-1.2.3-win-x64-core-setup.exe',
    'build-provenance.json', 'packaging-qa.json', 'payload.blockmap', 'desktop-core-linux-x64-linux.yml'];
  for (const name of names) writeFileSync(path.join(original, name), `Authored transfer bytes: ${name}\n`);
  const manifest = await releaseManifest({ product: 'desktop', version: '1.2.3', sourceSha: 'a'.repeat(40),
    publicSha: 'b'.repeat(40), assets: names.map(name => path.join(original, name)) });
  const assets = names.map(name => { const file = path.join(staged, name); copyFileSync(path.join(original, name), file); return file; });
  const notes = path.join(staged, 'release-notes.md'), manifestFile = path.join(staged, 'reader-release.json');
  writeFileSync(notes, 'Authored release notes'); writeFileSync(manifestFile, JSON.stringify(manifest));
  const audited = [];
  const audit = async (reviewed, files, attachments) => {
    assert.deepEqual(reviewed, manifest);
    for (const file of files) {
      const expected = reviewed.assets.find(item => item.name === path.basename(file));
      assert.equal(digest(readFileSync(file)), expected.sha256); audited.push(path.basename(file));
    }
    for (const file of attachments) { assert.ok(readFileSync(file).length); audited.push(path.basename(file)); }
  };
  return { root, original, staged, assets, notes, manifestFile, manifest, audited, audit, clients };
}
function remote(input, { existing = null, hiddenDraft = false, beforeUpload = async () => {}, corruptUpload = false, afterCreate = () => {}, hiddenStarters = false, dropPublishResponse = false, starterOnFailure = false } = {}) {
  let release = existing ? structuredClone(existing) : null;
  let nextId = 700; const calls = [], events = [], writes = [];
  let active = 0, peak = 0;
  const uploadUrl = 'https://uploads.github.com/repos/lwtlab/reader/releases/123/assets{?name,label}';
  if (release) { release.upload_url = uploadUrl; release.assets = release.assets.map(a => ({ ...a, id: a.id ?? nextId++ })); }
  const snapshot = () => release ? { ...structuredClone(release), assets: structuredClone(release.assets.filter(a => !hiddenStarters || a.state === 'uploaded')) } : null;
  const transport = { calls, events, writes, override: null };
  const github = async (args, opts = {}) => {
    calls.push(args); assert.equal(args[0], 'api', 'Production client uses REST metadata, never tag-based gh uploads');
    const url = new URL('https://api.github.com/' + args[1]), endpoint = url.pathname.replace('/repos/lwtlab/reader/', ''), method = args.includes('--method') ? args[args.indexOf('--method') + 1] : 'GET';
    if (transport.override) { const answer = await transport.override({ endpoint, method, url, args, opts }); if (answer !== undefined) return JSON.stringify(answer); }
    if (method === 'GET') {
      if (endpoint.startsWith('releases/tags/')) { if (!release || hiddenDraft) { const e = Error('GitHub HTTP 404'); e.status = 404; throw e; } return JSON.stringify(snapshot()); }
      if (endpoint === 'releases') return JSON.stringify(release ? [snapshot()] : []);
      if (endpoint === 'releases/123/assets') return JSON.stringify(release.assets);
      if (endpoint === 'releases/123') return JSON.stringify(snapshot());
      throw Error('Unexpected synthetic REST read');
    }
    assert.equal(input.audited.length, input.assets.length + 2, 'All exact staged payloads, notes and provenance precede mutations');
    if (method === 'POST' && endpoint === 'releases') {
      assert.equal(release, null); const body = JSON.parse(opts.input); assert.equal(body.draft, true); assert.equal(body.make_latest, 'false');
      assert(!('assets' in body)); writes.push('CREATE');
      release = { id: 123, ...body, upload_url: uploadUrl, assets: [] }; delete release.make_latest;
      afterCreate(release); return JSON.stringify(snapshot());
    }
    if (method === 'DELETE') { writes.push('DELETE'); const id = Number(endpoint.split('/').at(-1)); release.assets = release.assets.filter(a => a.id !== id); return ''; }
    assert.equal(method, 'PATCH'); assert.equal(endpoint, 'releases/123'); assert.equal(active, 0);
    assert.equal(release.assets.length, input.assets.length + 1); const body = JSON.parse(opts.input); assert.equal(body.make_latest, 'false');
    writes.push('PATCH'); Object.assign(release, Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'make_latest')));
    if (dropPublishResponse) throw Error('Synthetic response lost after publication');
    return JSON.stringify(snapshot());
  };
  const upload = async ({ file, url }) => {
    assert.equal(url.hostname, 'uploads.github.com'); assert.equal(url.pathname, '/repos/lwtlab/reader/releases/123/assets');
    assert.equal(url.searchParams.get('name'), file.name); assert.equal(input.audited.length, input.assets.length + 2);
    const name = file.name; active++; peak = Math.max(peak, active); events.push(['start', name]); writes.push('UPLOAD');
    try {
      await beforeUpload(name); await new Promise(resolve => setTimeout(resolve, 5)); assert(existsSync(file.path));
      const bytes = readFileSync(file.path); assert(!release.assets.some(a => a.name === name));
      const result = { id: nextId++, name, size: bytes.length, state: 'uploaded', digest: `sha256:${corruptUpload ? '0'.repeat(64) : digest(bytes)}` };
      release.assets.push(result); events.push(['end', name]); return result;
    } catch (error) {
      if (starterOnFailure) release.assets.push({ id: nextId++, name, size: file.bytes, state: 'starter', digest: null, created_at: new Date().toISOString() });
      throw error;
    } finally { active--; }
  };
  const createClient = () => {
    const client = createReleaseClient({ stateDir: path.join(input.root, 'remote'), identity: { manifest: input.manifest },
      files: [...input.manifest.assets, { name: 'reader-release.json', bytes: readFileSync(input.manifestFile).length, sha256: digest(readFileSync(input.manifestFile)) }], github, upload });
    input.clients.push(client); return client;
  };
  Object.assign(transport, { github, upload, newClient: createClient, client: createClient() });
  Object.defineProperties(transport, { active: { get: () => active }, peak: { get: () => peak }, release: { get: () => release } });
  return transport;
}

test('staged scans precede bounded concurrent uploads, verified payloads precede feeds and publication', async t => {
  const input = await fixture(t), transport = remote(input);
  const audit = async (...args) => {
    await input.audit(...args);
    for (const name of input.manifest.assets.map(file => file.name)) writeFileSync(path.join(input.original, name), 'Changed original, never upload this');
  };
  const result = await publishStagedRelease({ ...input, client: transport.client, audit, concurrency: 2 });
  assert.equal(result.mode, 'published');
  assert.equal(transport.peak, 2); assert.equal(transport.active, 0);
  assert.equal(transport.release.draft, false);
  assert.ok(result.uploadResults.every(item => item.status === 'UPLOADED'));
  const feed = input.assets.find(file => file.endsWith('.yml'));
  const feedStart = transport.events.findIndex(([event, name]) => event === 'start' && name === path.basename(feed));
  for (const file of [...input.assets.filter(file => file !== feed), input.manifestFile])
    assert.ok(transport.events.findIndex(([event, name]) => event === 'end' && name === path.basename(file)) < feedStart);
  for (const file of input.manifest.assets) assert.equal(transport.release.assets.find(asset => asset.name === file.name).digest, `sha256:${file.sha256}`);
});

test('a rejected upload retains per-file uncertainty, settles its tail and never publishes or starts a feed', async t => {
  const input = await fixture(t), first = path.basename(input.assets[0]), second = path.basename(input.assets[1]);
  const failed = deferred(), tail = deferred(), started = deferred();
  let count = 0, settled = false;
  const transport = remote(input, { beforeUpload: async name => {
    count++; if (count === 2) started.resolve();
    if (name === first) await failed.promise; else if (name === second) await tail.promise;
    else throw new Error('The queue dispatched a new item after failure');
  } });
  const pending = publishStagedRelease({ ...input, client: transport.client, concurrency: 2 })
    .then(() => { throw new Error('Unexpected publish'); }, error => { settled = true; return error; });
  await started.promise; failed.reject(new Error('Synthetic ambiguous transport failure'));
  await nextTurn(); assert.equal(settled, false); assert.ok(existsSync(input.assets[1]));
  assert.equal(count, 2); tail.resolve();
  const error = await pending;
  assert.equal(transport.active, 0);
  assert.equal(error.uploadResults.find(item => item.name === first).status, 'UNCONFIRMED');
  assert.equal(error.uploadResults.find(item => item.name === second).status, 'UPLOADED');
  assert.equal(error.uploadResults.length, input.assets.length + 1);
  assert.ok(error.uploadResults.slice(2).every(item => item.status === 'NOT_RUN'));
  assert.equal(transport.events.filter(([event]) => event === 'start').length, 2);
  assert.ok(!transport.writes.includes('PATCH'));
  assert.equal(transport.release.draft, true);
});

test('a hidden same-source draft resumes exact uploaded bytes without clobber or duplicate creation', async t => {
  const input = await fixture(t), first = input.manifest.assets[0];
  const existing = { id: 123, tag_name: input.manifest.tag, draft: true, prerelease: false,
    name: `Reader ${input.manifest.product} ${input.manifest.version}`, body: readFileSync(input.notes, 'utf8'),
    target_commitish: input.manifest.delivery.commit,
    assets: [{ ...first, size: first.bytes, digest: `sha256:${first.sha256}`, state: 'uploaded' }] };
  const transport = remote(input, { existing, hiddenDraft: true });
  const result = await publishStagedRelease({ ...input, client: transport.client });
  assert.equal(result.uploadResults.find(item => item.name === first.name).status, 'REUSED');
  assert.ok(!transport.writes.includes('CREATE'));
  assert.ok(!transport.events.some(([event, name]) => event === 'start' && name === first.name));
});

test('foreign, partial or colliding drafts and failed audit cause zero uploads', async t => {
  for (const mode of ['source', 'partial', 'collision', 'extra', 'privacy']) {
    const input = await fixture(t), first = input.manifest.assets[0];
    const existing = { id: 123, tag_name: input.manifest.tag, draft: mode !== 'published', prerelease: false,
      name: `Reader ${input.manifest.product} ${input.manifest.version}`, body: readFileSync(input.notes, 'utf8'),
      target_commitish: mode === 'source' ? 'c'.repeat(40) : input.manifest.delivery.commit,
      assets: [{ name: mode === 'extra' ? 'unreviewed.txt' : first.name, size: first.bytes,
        digest: `sha256:${mode === 'collision' ? '0'.repeat(64) : first.sha256}`, state: mode === 'partial' ? 'starter' : 'uploaded' }] };
    const transport = remote(input, { existing });
    await assert.rejects(publishStagedRelease({ ...input, client: transport.client,
      audit: mode === 'privacy' ? async () => { throw new Error('Synthetic privacy rejection'); } : input.audit }));
    assert.equal(transport.writes.length, 0, mode);
  }
});

test('successful HTTP transfer with wrong remote bytes cannot start feeds or publish', async t => {
  const input = await fixture(t), transport = remote(input, { corruptUpload: true });
  await assert.rejects(publishStagedRelease({ ...input, client: transport.client }), /not confirmed|unconfirmed|collision/);
  assert.ok(!transport.events.some(([event, name]) => event === 'start' && name.endsWith('.yml')));
  assert.ok(!transport.writes.includes('PATCH'));
});

test('draft lookup follows complete pages and never treats a full bounded list as proof of absence', async t => {
  const input = await fixture(t), first = input.manifest.assets[0];
  const existing = { id: 123, tag_name: input.manifest.tag, draft: true, prerelease: false,
    name: `Reader ${input.manifest.product} ${input.manifest.version}`, body: readFileSync(input.notes, 'utf8'),
    target_commitish: input.manifest.delivery.commit,
    assets: [{ ...first, size: first.bytes, digest: `sha256:${first.sha256}`, state: 'uploaded' }] };
  const transport = remote(input, { existing, hiddenDraft: true }), pages = [];
  transport.override = async ({ endpoint, method, url }) => {
    if (method === 'GET' && endpoint === 'releases') {
      pages.push(url.searchParams.get('page'));
      return url.searchParams.get('page') === '2' ? [existing] : Array.from({ length: 100 }, (_, n) => ({ id: 1000 + n, tag_name: `old-${n}` }));
    }
  };
  await publishStagedRelease({ ...input, client: transport.client });
  assert.deepEqual(pages, ['1', '2']); assert(!transport.writes.includes('CREATE'));
  const bounded = await fixture(t), remoteBounded = remote(bounded), reads = [];
  remoteBounded.override = async ({ endpoint, method, url }) => {
    assert.equal(method, 'GET', 'No write may follow incomplete draft lookup');
    if (endpoint === 'releases') { const page = Number(url.searchParams.get('page')); reads.push(page); return Array.from({ length: 100 }, (_, n) => ({ id: page * 100 + n, tag_name: `old-${page}-${n}` })); }
  };
  await assert.rejects(publishStagedRelease({ ...bounded, client: remoteBounded.client }), /pagination incomplete/);
  assert.equal(reads.length, 100); assert.equal(remoteBounded.writes.length, 0);
});

test('a resumed draft must retain the exact reviewed nonempty notes and product/version title', async t => {
  const privateText = 'AUTHORED-UNREVIEWED-DRAFT-CONTENT';
  for (const changed of [{ body: privateText }, { body: null }, { body: '' }, { body: undefined },
    { name: privateText }, { name: 'Reader mobile 1.2.3' }]) {
    const input = await fixture(t);
    const existing = { id: 123, tag_name: input.manifest.tag, draft: true, prerelease: false,
      target_commitish: input.manifest.delivery.commit,
      name: `Reader ${input.manifest.product} ${input.manifest.version}`,
      body: readFileSync(input.notes, 'utf8'), assets: [], ...changed };
    const unchanged = structuredClone(existing), transport = remote(input, { existing });
    await assert.rejects(publishStagedRelease({ ...input, client: transport.client }), error => {
      assert.match(error.message, /release (notes|title) differ/);
      assert.doesNotMatch(error.message, /AUTHORED-UNREVIEWED/);
      assert.ok(error.uploadResults.every(item => item.status === 'NOT_RUN'));
      return true;
    });
    assert.equal(input.audited.length, input.assets.length + 2);
    assert.equal(transport.writes.length, 0, 'Observed metadata drift must not be silently corrected');
    assert.deepEqual({ ...transport.release, upload_url: undefined }, { ...unchanged, upload_url: undefined });
  }
});

test('fresh create responses must match the scanned notes and title before any upload starts', async t => {
  for (const changed of [{ body: null }, { body: '' }, { body: 'AUTHORED-UNREVIEWED-FRESH-BODY' },
    { name: 'Reader desktop 9.9.9' }]) {
    const input = await fixture(t), transport = remote(input, { afterCreate: release => Object.assign(release, changed) });
    await assert.rejects(publishStagedRelease({ ...input, client: transport.client }), /release (notes|title) differ/);
    assert.deepEqual(transport.writes, ['CREATE']);
    assert.equal(transport.release.draft, true);
    for (const [key, value] of Object.entries(changed)) assert.equal(transport.release[key], value);
  }
});

test('the scanned notes snapshot cannot be changed during audit or while payloads upload', async t => {
  for (const phase of ['audit', 'upload']) {
    const input = await fixture(t);
    let changed = false;
    const replaceNotes = () => { changed = true; writeFileSync(input.notes, 'AUTHORED-NOTES-CHANGED-AFTER-SCAN'); };
    const transport = remote(input, { beforeUpload: async () => { if (phase === 'upload' && !changed) replaceNotes(); } });
    const audit = async (...args) => { await input.audit(...args); if (phase === 'audit') replaceNotes(); };
    await assert.rejects(publishStagedRelease({ ...input, client: transport.client, audit }), /notes changed/);
    assert.ok(!transport.writes.includes('PATCH'));
    if (phase === 'audit') assert.equal(transport.writes.length, 0);
    else assert.equal(transport.release.draft, true);
  }
});

test('explicit assets expose a starter hidden from embedded release.assets and block unowned cleanup', async t => {
  const input = await fixture(t), first = input.manifest.assets[0];
  const existing = { id: 123, tag_name: input.manifest.tag, draft: true, prerelease: false,
    target_commitish: input.manifest.delivery.commit, name: `Reader ${input.manifest.product} ${input.manifest.version}`,
    body: readFileSync(input.notes, 'utf8'), assets: [{ id: 601, name: first.name, size: first.bytes, digest: null, state: 'starter', created_at: new Date().toISOString() }] };
  const transport = remote(input, { existing, hiddenStarters: true });
  await assert.rejects(publishStagedRelease({ ...input, client: transport.client }), /upload incomplete/);
  assert(transport.calls.some(args => new URL('https://api.github.com/' + args[1]).pathname.endsWith('/assets')));
  assert.equal(transport.writes.length, 0);
  await assert.rejects(publishStagedRelease({ ...input, client: transport.client, cleanupStarters: [601] }), /not a settled failed upload owned/);
  assert.equal(transport.writes.length, 0);
});

test('lost publication response resumes a complete published release without another write', async t => {
  const input = await fixture(t), transport = remote(input, { dropPublishResponse: true });
  await assert.rejects(publishStagedRelease({ ...input, client: transport.client }), /PATCH unconfirmed/);
  assert.equal(transport.release.draft, false);
  const writes = [...transport.writes]; await transport.client.close(); transport.client = transport.newClient(); input.audited.length = 0;
  const result = await publishStagedRelease({ ...input, client: transport.client });
  assert.equal(result.recoveredPublished, true); assert.equal(result.mode, 'published');
  assert(result.uploadResults.every(row => row.status === 'REUSED')); assert.deepEqual(transport.writes, writes);
});

test('explicit owned failed starter cleanup resumes the same journal and never clobbers complete bytes', async t => {
  const input = await fixture(t); let fail = true;
  const transport = remote(input, { starterOnFailure: true, hiddenStarters: true, beforeUpload: async () => { if (fail) { fail = false; throw Error('Authored settled failed upload'); } } });
  await assert.rejects(publishStagedRelease({ ...input, client: transport.client, concurrency: 1 }));
  const starter = transport.release.assets.find(a => a.state === 'starter'); assert(starter);
  await transport.client.close(); transport.client = transport.newClient(); input.audited.length = 0;
  const result = await publishStagedRelease({ ...input, client: transport.client, concurrency: 1, cleanupStarters: [starter.id] });
  assert.equal(result.mode, 'published'); assert.equal(transport.writes.filter(x => x === 'DELETE').length, 1);
  assert(!transport.release.assets.some(a => a.id === starter.id)); assert(transport.release.assets.every(a => a.state === 'uploaded'));
  for (const file of input.manifest.assets) assert.equal(transport.release.assets.find(a => a.name === file.name).digest, 'sha256:' + file.sha256);
});
