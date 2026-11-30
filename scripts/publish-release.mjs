import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, createReadStream, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { promisify } from 'node:util';
import { auditPublication } from './privacy-publication.mjs';
import { uploadConcurrency, uploadQueue } from './release-upload-queue.mjs';

export const releaseRepository = 'lwtlab/reader';
const root = fileURLToPath(new URL('..', import.meta.url));
const execute = promisify(execFile);

export function releaseIdentity(product, version) {
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, 'Stable x.y.z version required');
  assert.ok(['desktop', 'mobile', 'extension'].includes(product), 'Unknown product');
  return {
    repository: releaseRepository,
    product,
    version,
    tag: product === 'mobile' ? `v${version}` : `${product}/v${version}`,
    latest: product === 'mobile',
  };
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
  else {
    assert.ok(names.some(name => name.startsWith(`Reader-${version}-`) && /\.(dmg|exe|deb|AppImage|zip)$/.test(name)), 'Desktop installer required');
  }
  const files = [];
  for (const file of assets) {
    const stat = statSync(file);
    assert.ok(stat.isFile() && stat.size > 0, 'Nonempty regular release files required');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    files.push({ name: path.basename(file), bytes: stat.size, sha256: hash.digest('hex') });
  }
  return {
    schemaVersion: 1,
    ...identity,
    source: { repository: 'lwtlab/lwt-core', commit: sourceSha },
    delivery: { repository: releaseRepository, commit: publicSha },
    // Hashes and provenance do not certify signing or application acceptance.
    verification: 'not-certified-by-publisher',
    assets: files,
  };
}

export function releaseCommands(manifest, notes) {
  const { tag, product, version, latest, delivery } = manifest;
  return [
    ['release', 'create', tag, '--repo', releaseRepository, '--target', delivery.commit,
      '--draft', '--latest=false', '--title', `Reader ${product} ${version}`, '--notes-file', notes],
    // Publication replaces the draft body with the exact reviewed notes as well.
    ['release', 'edit', tag, '--repo', releaseRepository, '--draft=false', `--latest=${latest}`, '--notes-file', notes],
  ];
}

async function githubCommand(args, { optional = false } = {}) {
  try {
    return (await execute('gh', args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })).stdout;
  } catch (cause) {
    if (optional && /\bHTTP 404\b/.test(String(cause.stderr))) return null;
    throw new Error('GitHub release request not confirmed; inspect remote state before retrying', { cause });
  }
}

/** All reviewed staged bytes precede writes; immutable payloads precede channel metadata. */
export async function publishStagedRelease({ manifest, notes, assets, manifestFile,
  concurrency = 2, github = githubCommand, audit = auditPublication }) {
  concurrency = uploadConcurrency(concurrency);
  const notesBytes = readFileSync(notes), notesText = notesBytes.toString('utf8');
  assert.ok(notesText.trim() && Buffer.from(notesText, 'utf8').equals(notesBytes), 'Nonempty UTF-8 release notes required');
  const metadataBytes = readFileSync(manifestFile);
  assert.deepEqual(JSON.parse(metadataBytes), manifest, 'Staged provenance differs from the reviewed manifest');
  const files = [...manifest.assets.map((file, index) => {
    assert.equal(path.basename(assets[index]), file.name, 'Staged upload order differs from the manifest');
    return { ...file, path: assets[index] };
  }), { name: 'reader-release.json', bytes: metadataBytes.length,
    sha256: createHash('sha256').update(metadataBytes).digest('hex'), path: manifestFile }];
  assert.equal(assets.length, manifest.assets.length);
  const results = new Map(files.map(({ name }) => [name, { name, status: 'NOT_RUN', durationMs: null }]));
  const save = values => { for (const result of values) results.set(result.name, result); };
  const api = async (endpoint, optional = false) => {
    const text = await github(['api', `repos/${releaseRepository}/${endpoint}`], { optional });
    return text === null ? null : JSON.parse(text);
  };
  const findRelease = async () => {
    const tagged = await api(`releases/tags/${manifest.tag}`, true);
    if (tagged) return tagged;
    const matches = [];
    for (let page = 1; page <= 20; page++) {
      const rows = await api(`releases?per_page=100${page === 1 ? '' : `&page=${page}`}`);
      assert.ok(Array.isArray(rows) && rows.length <= 100, 'Invalid release draft collection');
      matches.push(...rows.filter(release => release.tag_name === manifest.tag));
      assert.ok(matches.length <= 1, 'Ambiguous release draft; inspect remote state');
      if (rows.length < 100) return matches[0] ?? null;
    }
    throw new Error('Release draft lookup incomplete; inspect remote state before retrying');
  };
  function verifyExisting(release) {
    assert.equal(release.tag_name, manifest.tag);
    assert.equal(release.draft, true, 'Published versioned releases are immutable');
    assert.equal(release.prerelease, false);
    assert.equal(release.target_commitish, manifest.delivery.commit, 'Existing draft targets different public source');
    // Do not print an unreviewed draft body/title through an assertion diff.
    assert.ok(release.body === notesText, 'Existing draft notes differ from the reviewed staged notes');
    assert.ok(release.name === `Reader ${manifest.product} ${manifest.version}`, 'Existing draft title differs from this product/version');
    assert.ok(Array.isArray(release.assets));
    const names = new Set();
    for (const existing of release.assets) {
      assert.ok(!names.has(existing.name), 'Duplicate remote release asset'); names.add(existing.name);
      const expected = files.find(file => file.name === existing.name);
      assert.ok(expected, 'Existing draft has an unreviewed attachment');
      assert.equal(existing.state, 'uploaded', 'Remote upload is incomplete; inspect it before retrying');
      assert.equal(existing.digest, `sha256:${expected.sha256}`, 'Immutable release payload collision');
      assert.equal(existing.size, expected.bytes, 'Immutable release payload size differs');
    }
  }
  try {
    // This includes all attachments. No release mutation can precede the final scans.
    await audit(manifest, assets, [notes, manifestFile]);
    assert.ok(readFileSync(notes).equals(notesBytes), 'Staged release notes changed during privacy review');
    let release = await findRelease();
    if (release) verifyExisting(release);
    else {
      await github(releaseCommands(manifest, notes)[0]);
      release = await findRelease();
      assert.ok(release, 'Created draft must be queried before attempting any retry');
      verifyExisting(release);
    }
    for (const existing of release.assets) results.set(existing.name, { name: existing.name, status: 'REUSED', durationMs: 0 });
    const groups = [files.filter(file => !/\.ya?ml$/i.test(file.name)), files.filter(file => /\.ya?ml$/i.test(file.name))];
    for (const group of groups) {
      const pending = group.filter(file => !release.assets.some(asset => asset.name === file.name));
      try {
        save(await uploadQueue(pending, file => github(['release', 'upload', manifest.tag,
          '--repo', releaseRepository, file.path]), { concurrency }));
      } catch (error) { if (error.uploadResults) save(error.uploadResults); throw error; }
      // Re-query even successful writes: transport success alone is not byte proof.
      release = await api(`releases/${release.id}`);
      verifyExisting(release);
      for (const file of group) assert.ok(release.assets.some(asset => asset.name === file.name), 'Uploaded release payload is missing');
    }
    assert.ok(readFileSync(notes).equals(notesBytes), 'Reviewed release notes changed before publication');
    await github(releaseCommands(manifest, notes)[1]);
    return { mode: 'published', releaseId: release.id, uploadConcurrency: concurrency, uploadResults: [...results.values()] };
  } catch (error) {
    const failure = error instanceof Error ? error : new Error('Release operation failed', { cause: error });
    failure.uploadResults = [...results.values()];
    throw failure;
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    product: { type: 'string' }, version: { type: 'string' },
    'source-sha': { type: 'string' }, notes: { type: 'string' },
    'delivery-sha': { type: 'string' },
    asset: { type: 'string', multiple: true }, publish: { type: 'boolean', default: false },
    'upload-concurrency': { type: 'string', default: '2' },
    help: { type: 'boolean', default: false },
  } });
  if (values.help) {
    console.log('Usage: node scripts/publish-release.mjs --product mobile|desktop|extension --version x.y.z --source-sha <40 hex> --notes <file> --asset <file> [--asset <file>] [--delivery-sha <original public commit>] [--upload-concurrency 1..4] [--publish]');
    console.log('Default: plan-only. --publish uploads a draft, then publishes; only mobile becomes Latest.');
    return;
  }
  const publisherToolSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  assert.match(publisherToolSha, /^[a-f0-9]{40}$/, 'Full publisher tool SHA required');
  // A corrected publisher may resume the same immutable draft without relabeling its provenance.
  const publicSha = values['delivery-sha'] ?? publisherToolSha;
  const concurrency = uploadConcurrency(values['upload-concurrency']);
  const assets = (values.asset ?? []).map(file => path.resolve(file));
  const notes = path.resolve(values.notes ?? '');
  assert.ok(readFileSync(notes, 'utf8').trim(), 'Release notes required');
  const manifest = await releaseManifest({
    product: values.product, version: values.version, sourceSha: values['source-sha'], publicSha, assets,
  });
  if (!values.publish) {
    console.log(JSON.stringify({ mode: 'plan-only', publisherToolSha, uploadConcurrency: concurrency, manifest }, null, 2));
    return;
  }
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim(), '', 'Commit public changes before publishing');
  // Check the target in the PUBLIC repository; never target a private source commit.
  const remote = (await githubCommand(['api', `repos/${releaseRepository}/commits/${publicSha}`, '--jq', '.sha'])).trim();
  assert.equal(remote, publicSha, 'Public commit must already be pushed');
  const directory = mkdtempSync(path.join(tmpdir(), 'reader-release-'));
  try {
    const staged = assets.map(file => {
      const target = path.join(directory, path.basename(file));
      copyFileSync(file, target);
      return target;
    });
    const snapshot = await releaseManifest({
      product: values.product, version: values.version, sourceSha: values['source-sha'], publicSha, assets: staged,
    });
    assert.deepEqual(snapshot.assets, manifest.assets, 'Release inputs changed while staging');
    const stagedNotes = path.join(directory, 'release-notes.md');
    const notesText = readFileSync(notes, 'utf8');
    writeFileSync(stagedNotes, notesText);
    const manifestFile = path.join(directory, 'reader-release.json');
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    // Check the private staged copies, not mutable original paths. No upload precedes this gate.
    const result = await publishStagedRelease({ manifest, notes: stagedNotes, assets: staged, manifestFile, concurrency });
    console.log(JSON.stringify({ ...result, publisherToolSha }, null, 2));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); if (error.uploadResults)
    console.error(JSON.stringify({ kind: 'reader-release-uploads', status: 'INCOMPLETE', results: error.uploadResults })); process.exitCode = 1; });
}
