import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { publishStagedRelease, releaseManifest } from './publish-release.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
};
async function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'reader-publish-transfer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
  return { root, original, staged, assets, notes, manifestFile, manifest, audited, audit };
}
function remote(input, { existing = null, hiddenDraft = false, beforeUpload = async () => {}, corruptUpload = false, afterCreate = () => {} } = {}) {
  let release = existing;
  const calls = [], events = [];
  let active = 0, peak = 0;
  const github = async (args, { optional = false } = {}) => {
    calls.push(args);
    if (args[0] === 'api') {
      const endpoint = args[1];
      if (endpoint.endsWith(`/releases/tags/${input.manifest.tag}`)) {
        assert.equal(optional, true);
        return release && !hiddenDraft ? JSON.stringify(release) : null;
      }
      if (endpoint.endsWith('/releases?per_page=100')) return JSON.stringify(release ? [release] : []);
      if (endpoint.endsWith('/releases/123')) return JSON.stringify(release);
      throw new Error('Unexpected synthetic read');
    }
    assert.equal(input.audited.length, input.assets.length + 2, 'All exact staged files and attachments must pass before any mutation');
    if (args[1] === 'create') {
      assert.equal(release, null);
      assert.ok(args.includes('--draft') && args.includes('--latest=false'));
      assert.ok(!args.includes(input.manifestFile) && !args.some(arg => input.assets.includes(arg)), 'Create must not hide uploads inside gh');
      release = { id: 123, tag_name: input.manifest.tag, draft: true, prerelease: false,
        target_commitish: input.manifest.delivery.commit, name: `Reader ${input.manifest.product} ${input.manifest.version}`,
        body: readFileSync(input.notes, 'utf8'), assets: [] };
      afterCreate(release);
      return '';
    }
    if (args[1] === 'upload') {
      assert.ok(!args.includes('--clobber'));
      const file = args.at(-1), name = path.basename(file);
      active++; peak = Math.max(peak, active); events.push(['start', name]);
      try {
        await beforeUpload(name, args);
        await new Promise(resolve => setTimeout(resolve, 5));
        assert.ok(existsSync(file), 'An in-flight transport must retain its staged file');
        const bytes = readFileSync(file);
        assert.ok(!release.assets.some(asset => asset.name === name));
        release.assets.push({ name, bytes, size: bytes.length, state: 'uploaded',
          digest: `sha256:${corruptUpload ? '0'.repeat(64) : digest(bytes)}` });
        events.push(['end', name]);
        return '';
      } finally { active--; }
    }
    assert.equal(args[1], 'edit');
    assert.equal(active, 0);
    assert.equal(release.assets.length, input.assets.length + 1);
    assert.ok(args.includes('--draft=false') && args.includes('--latest=false'));
    assert.equal(args[args.indexOf('--notes-file') + 1], input.notes);
    release.draft = false;
    return '';
  };
  return { github, calls, events, get active() { return active; }, get peak() { return peak; }, get release() { return release; } };
}

test('staged scans precede bounded concurrent uploads, verified payloads precede feeds and publication', async t => {
  const input = await fixture(t), transport = remote(input);
  const audit = async (...args) => {
    await input.audit(...args);
    for (const name of input.manifest.assets.map(file => file.name)) writeFileSync(path.join(input.original, name), 'Changed original, never upload this');
  };
  const result = await publishStagedRelease({ ...input, github: transport.github, audit, concurrency: 2 });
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
  const pending = publishStagedRelease({ ...input, github: transport.github, concurrency: 2 })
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
  assert.equal(transport.calls.filter(args => args[1] === 'upload').length, 2);
  assert.ok(!transport.calls.some(args => args[1] === 'edit'));
  assert.equal(transport.release.draft, true);
});

test('a hidden same-source draft resumes exact uploaded bytes without clobber or duplicate creation', async t => {
  const input = await fixture(t), first = input.manifest.assets[0];
  const existing = { id: 123, tag_name: input.manifest.tag, draft: true, prerelease: false,
    name: `Reader ${input.manifest.product} ${input.manifest.version}`, body: readFileSync(input.notes, 'utf8'),
    target_commitish: input.manifest.delivery.commit,
    assets: [{ ...first, size: first.bytes, digest: `sha256:${first.sha256}`, state: 'uploaded' }] };
  const transport = remote(input, { existing, hiddenDraft: true });
  const result = await publishStagedRelease({ ...input, github: transport.github });
  assert.equal(result.uploadResults.find(item => item.name === first.name).status, 'REUSED');
  assert.ok(!transport.calls.some(args => args[1] === 'create'));
  assert.ok(!transport.calls.some(args => args[1] === 'upload' && path.basename(args.at(-1)) === first.name));
});

test('foreign, already published, partial or colliding drafts and failed audit cause zero uploads', async t => {
  for (const mode of ['source', 'published', 'partial', 'collision', 'extra', 'privacy']) {
    const input = await fixture(t), first = input.manifest.assets[0];
    const existing = { id: 123, tag_name: input.manifest.tag, draft: mode !== 'published', prerelease: false,
      name: `Reader ${input.manifest.product} ${input.manifest.version}`, body: readFileSync(input.notes, 'utf8'),
      target_commitish: mode === 'source' ? 'c'.repeat(40) : input.manifest.delivery.commit,
      assets: [{ name: mode === 'extra' ? 'unreviewed.txt' : first.name, size: first.bytes,
        digest: `sha256:${mode === 'collision' ? '0'.repeat(64) : first.sha256}`, state: mode === 'partial' ? 'starter' : 'uploaded' }] };
    const transport = remote(input, { existing });
    await assert.rejects(publishStagedRelease({ ...input, github: transport.github,
      audit: mode === 'privacy' ? async () => { throw new Error('Synthetic privacy rejection'); } : input.audit }));
    assert.ok(!transport.calls.some(args => args[0] === 'release'), mode);
  }
});

test('successful HTTP transfer with wrong remote bytes cannot start feeds or publish', async t => {
  const input = await fixture(t), transport = remote(input, { corruptUpload: true });
  await assert.rejects(publishStagedRelease({ ...input, github: transport.github }), /collision/);
  assert.ok(!transport.calls.some(args => args[1] === 'upload' && args.at(-1).endsWith('.yml')));
  assert.ok(!transport.calls.some(args => args[1] === 'edit'));
});

test('draft lookup follows complete pages and never treats a full bounded list as proof of absence', async t => {
  const input = await fixture(t), first = input.manifest.assets[0];
  const existing = { id: 123, tag_name: input.manifest.tag, draft: true, prerelease: false,
    name: `Reader ${input.manifest.product} ${input.manifest.version}`, body: readFileSync(input.notes, 'utf8'),
    target_commitish: input.manifest.delivery.commit,
    assets: [{ ...first, size: first.bytes, digest: `sha256:${first.sha256}`, state: 'uploaded' }] };
  const transport = remote(input, { existing, hiddenDraft: true }), pages = [];
  const github = async (args, options) => {
    if (args[0] === 'api' && args[1].includes('/releases?per_page=100')) {
      pages.push(args[1]);
      return JSON.stringify(args[1].includes('&page=2') ? [existing] : Array.from({ length: 100 }, (_, id) => ({ id, tag_name: `old-${id}` })));
    }
    return transport.github(args, options);
  };
  await publishStagedRelease({ ...input, github });
  assert.equal(pages.length, 2); assert.ok(pages[1].endsWith('&page=2'));
  assert.ok(!transport.calls.some(args => args[1] === 'create'));

  const bounded = await fixture(t), reads = [];
  await assert.rejects(publishStagedRelease({ ...bounded, github: async args => {
    assert.equal(args[0], 'api', 'No write may follow an incomplete draft lookup');
    if (args[1].includes('/releases/tags/')) return null;
    reads.push(args[1]);
    return JSON.stringify(Array.from({ length: 100 }, (_, id) => ({ id, tag_name: `old-${id}` })));
  } }), /lookup incomplete/);
  assert.equal(reads.length, 20);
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
    await assert.rejects(publishStagedRelease({ ...input, github: transport.github }), error => {
      assert.match(error.message, /draft (notes|title) differ/);
      assert.doesNotMatch(error.message, /AUTHORED-UNREVIEWED/);
      assert.ok(error.uploadResults.every(item => item.status === 'NOT_RUN'));
      return true;
    });
    assert.equal(input.audited.length, input.assets.length + 2);
    assert.ok(!transport.calls.some(args => args[0] === 'release'), 'Observed metadata drift must not be silently corrected');
    assert.deepEqual(transport.release, unchanged);
  }
});

test('fresh create responses must match the scanned notes and title before any upload starts', async t => {
  for (const changed of [{ body: null }, { body: '' }, { body: 'AUTHORED-UNREVIEWED-FRESH-BODY' },
    { name: 'Reader desktop 9.9.9' }]) {
    const input = await fixture(t), transport = remote(input, { afterCreate: release => Object.assign(release, changed) });
    await assert.rejects(publishStagedRelease({ ...input, github: transport.github }), /draft (notes|title) differ/);
    assert.deepEqual(transport.calls.filter(args => args[0] === 'release').map(args => args[1]), ['create']);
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
    await assert.rejects(publishStagedRelease({ ...input, github: transport.github, audit }), /notes changed/);
    assert.ok(!transport.calls.some(args => args[1] === 'edit'));
    if (phase === 'audit') assert.ok(!transport.calls.some(args => args[0] === 'release'));
    else assert.equal(transport.release.draft, true);
  }
});
