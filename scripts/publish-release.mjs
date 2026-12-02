import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, lstatSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { auditPublication } from './privacy-publication.mjs';
import { uploadConcurrency, uploadQueue } from './release-upload-queue.mjs';
import { createReleaseClient } from './github-release-client.mjs';
import { openReleaseTransaction } from './release-transaction.mjs';

export const releaseRepository = 'lwtlab/reader';
const root = fileURLToPath(new URL('..', import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function releaseIdentity(product, version) {
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, 'Stable x.y.z version required');
  assert.ok(['desktop', 'mobile', 'extension'].includes(product), 'Unknown product');
  return { repository: releaseRepository, product, version,
    tag: product === 'mobile' ? `v${version}` : `${product}/v${version}`, latest: product === 'mobile' };
}

export async function releaseManifest({ product, version, sourceSha, publicSha, assets }) {
  const identity = releaseIdentity(product, version);
  assert.match(sourceSha, /^[a-f0-9]{40}$/, 'Full private source SHA required');
  assert.match(publicSha, /^[a-f0-9]{40}$/, 'Full public commit SHA required');
  assert.ok(assets.length, 'At least one release asset required');
  const names = assets.map(file => path.basename(file));
  assert.equal(new Set(names).size, names.length, 'Duplicate asset basenames');
  assert.ok(!names.some(name => ['reader-release.json', 'release-notes.md'].includes(name)), 'Reserved publisher filename');
  const expected = product === 'mobile' ? `lwt-reader-${version}.apk` : `reader-clipper-v${version}.zip`;
  if (product !== 'desktop') assert.ok(names.includes(expected), `Missing ${expected}`);
  else assert.ok(names.some(name => name.startsWith(`Reader-${version}-`) && /\.(dmg|exe|deb|AppImage|zip)$/.test(name)), 'Desktop installer required');
  const files = [];
  for (const file of assets) {
    const stat = lstatSync(file);
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0, 'Nonempty regular release files required');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    const after = lstatSync(file);
    for (const key of ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs']) assert.equal(after[key], stat[key], 'Release input changed while hashing');
    files.push({ name: path.basename(file), bytes: stat.size, sha256: hash.digest('hex') });
  }
  return { schemaVersion: 1, ...identity,
    source: { repository: 'lwtlab/lwt-core', commit: sourceSha },
    delivery: { repository: releaseRepository, commit: publicSha },
    verification: 'not-certified-by-publisher', assets: files };
}

export function releaseMetadata(manifest, notesText) {
  return { tag_name: manifest.tag, target_commitish: manifest.delivery.commit,
    draft: true, prerelease: false, make_latest: 'false',
    name: `Reader ${manifest.product} ${manifest.version}`, body: notesText };
}

/** Privacy precedes every mutation; complete ID-based inventory precedes any resumed upload. */
export async function publishStagedRelease({ manifest, notes, assets, manifestFile,
  concurrency = 2, github, client: suppliedClient, audit = auditPublication,
  releaseId, cleanupStarters = [] }) {
  concurrency = uploadConcurrency(concurrency);
  const client = suppliedClient ?? createReleaseClient({ github, tag: manifest.tag });
  const notesBytes = readFileSync(notes), notesText = notesBytes.toString('utf8');
  assert.ok(notesText.trim() && Buffer.from(notesText, 'utf8').equals(notesBytes), 'Nonempty UTF-8 release notes required');
  const metadataBytes = readFileSync(manifestFile);
  assert.deepEqual(JSON.parse(metadataBytes), manifest, 'Staged provenance differs from reviewed manifest');
  assert.equal(assets.length, manifest.assets.length);
  const files = [...manifest.assets.map((file, index) => {
    assert.equal(path.basename(assets[index]), file.name, 'Staged upload order differs from manifest');
    return { ...file, path: assets[index] };
  }), { name: 'reader-release.json', bytes: metadataBytes.length, sha256: digest(metadataBytes), path: manifestFile }];
  const results = new Map(files.map(({ name }) => [name, { name, status: 'NOT_RUN', durationMs: null }]));
  const verify = release => {
    assert.equal(release.tag_name, manifest.tag);
    assert.equal(release.prerelease, false);
    assert.equal(release.target_commitish, manifest.delivery.commit, 'Existing release targets different public source');
    assert.ok(release.body === notesText, 'Existing release notes differ from reviewed staged notes');
    assert.ok(release.name === `Reader ${manifest.product} ${manifest.version}`, 'Existing release title differs from product/version');
    assert.ok(Array.isArray(release.assets));
    const names = new Set();
    for (const existing of release.assets) {
      assert.ok(!names.has(existing.name), 'Duplicate remote release asset'); names.add(existing.name);
      const expected = files.find(file => file.name === existing.name);
      assert.ok(expected, 'Existing release has an unreviewed attachment');
      assert.equal(existing.state, 'uploaded', 'Remote upload incomplete; explicitly inspect or clean the owned failed starter');
      assert.equal(existing.digest, `sha256:${expected.sha256}`, 'Immutable release payload collision');
      assert.equal(existing.size, expected.bytes, 'Immutable release payload size differs');
    }
    if (!release.draft) assert.equal(release.assets.length, files.length, 'Published versioned releases are immutable');
  };
  try {
    await audit(manifest, assets, [notes, manifestFile]);
    assert.ok(readFileSync(notes).equals(notesBytes), 'Staged release notes changed during privacy review');
    let release = await client.resolve(manifest.tag, { releaseId });
    if (!release) {
      assert.equal(cleanupStarters.length, 0, 'Starter cleanup requires an existing owned release');
      release = await client.create(releaseMetadata(manifest, notesText));
      assert.equal(release.draft, true, 'A new release must remain a draft');
    }
    for (const id of cleanupStarters) release = await client.cleanupStarter(release, id, files);
    verify(release);
    for (const existing of release.assets) results.set(existing.name, { name: existing.name, status: 'REUSED', durationMs: 0 });
    // A lost publication response is closed by actual complete, immutable public bytes, never another PATCH.
    if (!release.draft) return { mode: 'published', recoveredPublished: true, releaseId: release.id,
      uploadConcurrency: concurrency, uploadResults: [...results.values()] };
    for (const group of [files.filter(file => !/\.ya?ml$/i.test(file.name)), files.filter(file => /\.ya?ml$/i.test(file.name))]) {
      const pending = group.filter(file => !release.assets.some(asset => asset.name === file.name));
      try {
        for (const result of await uploadQueue(pending, file => client.upload(release, file), { concurrency })) results.set(result.name, result);
      } catch (error) { for (const result of error.uploadResults ?? []) results.set(result.name, result); throw error; }
      release = await client.resolve(manifest.tag, { releaseId: release.id });
      verify(release);
      for (const file of group) assert.ok(release.assets.some(asset => asset.name === file.name), 'Uploaded release payload missing');
    }
    assert.ok(readFileSync(notes).equals(notesBytes), 'Reviewed release notes changed before publication');
    await client.patch(release, { draft: false, make_latest: manifest.latest ? 'true' : 'false', body: notesText });
    const published = await client.resolve(manifest.tag, { releaseId: release.id });
    verify(published); assert.equal(published.draft, false, 'Publication must be confirmed by current remote state');
    return { mode: 'published', releaseId: release.id, uploadConcurrency: concurrency, uploadResults: [...results.values()] };
  } catch (error) {
    const failure = error instanceof Error ? error : new Error('Release operation failed', { cause: error });
    failure.uploadResults = [...results.values()]; throw failure;
  } finally { if (!suppliedClient) await client.close(); }
}

async function main() {
  const { values } = parseArgs({ options: {
    product: { type: 'string' }, version: { type: 'string' }, 'source-sha': { type: 'string' },
    notes: { type: 'string' }, 'delivery-sha': { type: 'string' }, asset: { type: 'string', multiple: true },
    publish: { type: 'boolean', default: false }, 'upload-concurrency': { type: 'string', default: '2' },
    'state-dir': { type: 'string' }, 'release-id': { type: 'string' },
    'cleanup-starter': { type: 'string', multiple: true }, help: { type: 'boolean', default: false },
  } });
  if (values.help) {
    console.log('Usage: node scripts/publish-release.mjs --product mobile|desktop|extension --version x.y.z --source-sha <40 hex> --notes <file> --asset <file> [--asset <file>] [--delivery-sha <public commit>] [--upload-concurrency 1..4] [--state-dir <private directory>] [--release-id <id>] [--cleanup-starter <owned-id>] [--publish]');
    console.log('Default: plan-only. Reuse the same private state directory to resume exact staged bytes. Only mobile becomes Latest.'); return;
  }
  const publisherToolSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const publicSha = values['delivery-sha'] ?? publisherToolSha;
  const assets = (values.asset ?? []).map(file => path.resolve(file)), notes = path.resolve(values.notes ?? '');
  const manifest = await releaseManifest({ product: values.product, version: values.version,
    sourceSha: values['source-sha'], publicSha, assets });
  const concurrency = uploadConcurrency(values['upload-concurrency']);
  if (!values.publish) {
    console.log(JSON.stringify({ mode: 'plan-only', publisherToolSha, uploadConcurrency: concurrency, manifest }, null, 2)); return;
  }
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim(), '', 'Commit public changes before publishing');
  const stateDir = values['state-dir'] ? path.resolve(values['state-dir']) : mkdtempSync(path.join(realpathSync(tmpdir()), 'reader-release-state-'));
  const notesBytes = readFileSync(notes), manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  const transaction = await openReleaseTransaction({ stateDir, identity: { kind: 'versioned-release', manifest, notesSha256: digest(notesBytes) },
    files: [...assets.map((file, index) => ({ file, ...manifest.assets[index] })),
      { name: 'release-notes.md', content: notesBytes }, { name: 'reader-release.json', content: manifestBytes }] });
  let client;
  try {
    client = createReleaseClient({ stateDir: path.join(stateDir, 'remote'), tag: manifest.tag, identity: { manifest, notesSha256: digest(notesBytes) },
      files: [...manifest.assets, { name: 'reader-release.json', bytes: manifestBytes.length, sha256: digest(manifestBytes) }] });
    const remote = await client.publicCommit(publicSha); assert.equal(remote, publicSha, 'Public commit must already be pushed');
    const staged = new Map(transaction.files.map(file => [file.name, file.file]));
    const result = await publishStagedRelease({ manifest, notes: staged.get('release-notes.md'),
      assets: manifest.assets.map(file => staged.get(file.name)), manifestFile: staged.get('reader-release.json'),
      concurrency, client, releaseId: values['release-id'], cleanupStarters: values['cleanup-starter'] ?? [],
      audit: (reviewed, payloads, attachments) => auditPublication(reviewed, payloads, attachments, transaction.audit) });
    console.log(JSON.stringify({ ...result, publisherToolSha, stateDirectory: stateDir }, null, 2));
  } catch (error) { console.error(JSON.stringify({ kind: 'reader-release-recovery', stateDirectory: stateDir })); throw error; }
  finally { await client?.close(); await transaction.close(); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
  console.error(error.message); if (error.uploadResults) console.error(JSON.stringify({ kind: 'reader-release-uploads', status: 'INCOMPLETE', results: error.uploadResults })); process.exitCode = 1;
});
