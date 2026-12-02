import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import https from 'node:https';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const id = value => {
  if (typeof value === 'string') { assert.match(value, /^[1-9]\d*$/, 'Canonical positive GitHub ID required'); value = Number(value); }
  assert.ok(Number.isSafeInteger(value) && value > 0, 'Positive GitHub ID required'); return value;
};
const sameFile = (a, b) => ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => a[key] === b[key]);
const matches = (asset, file) => asset.state === 'uploaded' && asset.name === file.name
  && asset.size === file.bytes && asset.digest === `sha256:${file.sha256}`;
const safeName = name => { assert.ok(typeof name === 'string' && name.length && !/[\x00-\x1f/\\]/.test(name), 'Invalid asset name'); return name; };

function safeFailure(error) {
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : undefined;
  const status = error?.status ?? error?.statusCode;
  return { ...(code ? { code } : {}), ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}) };
}

const transientCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'ERR_SSL_SSLV3_ALERT_BAD_RECORD_MAC', 'ERR_SSL_UNEXPECTED_EOF_WHILE_READING']);
const transientRead = error => Number.isInteger(error?.status) ? [502, 503, 504].includes(error.status) : transientCodes.has(error?.code);
const metadataHash = (release, includeAssets = true) => sha(canonical(Object.fromEntries(['id', 'tag_name', 'name', 'body', 'target_commitish', 'draft', 'prerelease', ...(includeAssets ? ['assets'] : [])]
  .map(key => [key, key === 'assets' ? release.assets.map(asset => ({ ...asset })).sort((a, b) => a.id - b.id) : release[key]]))));
const previousAsset = asset => Object.fromEntries(['id', 'name', 'state', 'size', 'digest', 'created_at'].filter(key => asset[key] !== undefined).map(key => [key, asset[key]]));

function stateDirectory(directory) {
  const absolute = path.resolve(directory);
  try { lstatSync(absolute); }
  catch (error) { if (error.code !== 'ENOENT') throw error; mkdirSync(absolute, { recursive: true, mode: 0o700 }); }
  const stat = lstatSync(absolute);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'State root must be a real directory');
  // The selected root may have OS path aliases (for example macOS /var).
  return realpathSync(absolute);
}
function readRegular(file, root) {
  const before = lstatSync(file);
  assert.ok(before.isFile() && !before.isSymbolicLink(), 'State file must be a regular file');
  if (root) assert.equal(path.dirname(realpathSync(file)), root, 'State file escapes selected root');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    assert.ok(sameFile(before, fstatSync(fd)), 'State file changed while opening');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

/** No shell, token arguments, retry, or redirect. Errors omit credential-bearing child output. */
export function githubCommand(args, { input, timeout = 45_000, encoding = 'utf8', maxBuffer = 20 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const officialArgs = args[0] === 'api' ? [...args, '--hostname', 'github.com'] : args;
    const child = execFile('gh', officialArgs, { encoding, timeout, maxBuffer }, (error, stdout, stderr) => {
      if (error) {
        const failure = new Error(/\bHTTP 404\b/.test(stderr) ? 'GitHub HTTP 404' : 'GitHub request unconfirmed');
        Object.assign(failure, safeFailure(error));
        const status = Number(/\bHTTP ([1-5]\d{2})\b/.exec(String(stderr))?.[1]);
        if (Number.isInteger(status)) failure.status = status;
        if (!failure.code && error.killed) failure.code = 'ETIMEDOUT';
        if (!failure.code && /unexpected EOF|\bEOF\b|connection reset|broken pipe/i.test(String(stderr))) failure.code = 'ECONNRESET';
        if (!failure.code && /(?:TLS handshake|connection|i\/o) (?:timed out|timeout)/i.test(String(stderr))) failure.code = 'ETIMEDOUT';
        reject(failure);
      } else resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** The injected transport has the same settle-before-reject contract as this implementation. */
export async function uploadReleaseAsset({ url, file, token, timeout = 600_000, requestFactory = https.request }) {
  url = new URL(url);
  assert.equal(url.protocol, 'https:'); assert.equal(url.hostname, 'uploads.github.com');
  assert.equal(url.port + url.username + url.password, '');
  assert.match(url.pathname, /^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/[1-9]\d*\/assets$/);
  assert.equal(url.searchParams.get('name'), file.name);
  const before = lstatSync(file.path);
  assert.ok(before.isFile() && !before.isSymbolicLink() && before.size === file.bytes, 'Upload source is not the reviewed regular file');
  const sourceFd = openSync(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  if (!sameFile(before, fstatSync(sourceFd))) { closeSync(sourceFd); throw new Error('Upload source identity changed before opening'); }
  return new Promise((resolve, reject) => {
    let request, stream, response, failure, body = '', result;
    let requestClosed = false, streamClosed = false, responseClosed = true, finished = false;
    const hash = createHash('sha256');
    const settle = () => {
      if (finished || !requestClosed || !streamClosed || !responseClosed) return;
      finished = true; clearTimeout(timer);
      try {
        if (failure) throw failure;
        assert.ok(sameFile(before, lstatSync(file.path)), 'Upload source identity changed');
        assert.equal(hash.digest('hex'), file.sha256, 'Upload source SHA differs');
        assert.ok(result && matches(result, file), 'Upload response bytes/state differ'); id(result.id);
        resolve(result);
      } catch (error) { reject(Object.assign(new Error('Upload not confirmed; inspect complete remote assets before resuming'), safeFailure(error))); }
    };
    const stop = error => {
      failure ??= error;
      request?.destroy(); stream?.destroy(); response?.destroy(); settle();
    };
    const timer = setTimeout(() => stop(Object.assign(new Error('Upload deadline exceeded'), { code: 'ETIMEDOUT' })), timeout);
    try { request = requestFactory(url, { method: 'POST', agent: false, headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'reader-release-client',
      'Content-Type': 'application/octet-stream', 'Content-Length': file.bytes,
    } }, incoming => {
      response = incoming; responseClosed = false;
      incoming.on('data', chunk => { body += chunk; if (body.length > 1024 * 1024) stop(new Error('Oversize upload response')); });
      incoming.on('error', stop);
      incoming.on('end', () => { try { assert.equal(incoming.statusCode, 201); result = JSON.parse(body); } catch { failure ??= Object.assign(new Error('Upload response not confirmed'), { code: 'HTTP_ERROR', status: incoming.statusCode }); } });
      incoming.on('close', () => { responseClosed = true; settle(); });
    });
    } catch (error) { closeSync(sourceFd); requestClosed = true; streamClosed = true; stop(error); return; }
    request.on('error', stop);
    request.on('close', () => { requestClosed = true; if (!streamClosed) stream.destroy(); settle(); });
    stream = createReadStream(null, { fd: sourceFd, autoClose: true });
    stream.on('data', chunk => hash.update(chunk)); stream.on('error', stop);
    stream.on('close', () => { streamClosed = true; settle(); });
    stream.pipe(request);
  });
}

/** A persistent journal owns one reviewed release transaction, never a user evidence lifecycle. */
export function createReleaseClient({ stateDir, identity = {}, files, tag, github: gh = githubCommand, upload: injectedUpload } = {}) {
  const uploadTransport = injectedUpload ?? (gh === githubCommand ? uploadReleaseAsset : null);
  let mutationTag = tag ?? identity.manifest?.tag;
  let mutationReleaseId;
  const persistent = Boolean(stateDir);
  stateDir ??= mkdtempSync(path.join(realpathSync(tmpdir()), 'reader-release-client-'));
  files ??= identity.files ?? identity.manifest?.assets ?? [];
  assert.ok(stateDir && identity && Array.isArray(files), 'Transaction identity and files required');
  const repository = identity.repository ?? 'lwtlab/reader';
  assert.match(repository, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
  const expected = files.map(file => ({ name: safeName(file.name), bytes: file.bytes, sha256: file.sha256 }));
  for (const file of expected) { assert.ok(Number.isSafeInteger(file.bytes) && file.bytes > 0); assert.match(file.sha256, /^[a-f0-9]{64}$/); }
  assert.equal(new Set(expected.map(file => file.name)).size, expected.length, 'Duplicate expected asset');
  const directory = stateDirectory(stateDir);
  const lock = path.join(directory, 'owner.lock');
  let staleOwner, lockFd;
  try { lockFd = openSync(lock, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const before = lstatSync(lock), bytes = readRegular(lock, directory);
    assert.ok(before.isFile() && !before.isSymbolicLink(), 'Lock must be a regular file');
    const owner = JSON.parse(bytes);
    assert.equal(owner.hostname, hostname(), 'Lock belongs to another host');
    id(owner.pid); assert.ok(typeof owner.session === 'string' && owner.session.length, 'Invalid lock owner');
    try { process.kill(owner.pid, 0); throw new Error('Release transaction owner is alive'); }
    catch (cause) { if (cause.code !== 'ESRCH') throw cause; }
    assert.ok(sameFile(before, lstatSync(lock)) && readRegular(lock, directory).equals(bytes), 'Lock changed during recovery');
    const history = openSync(path.join(directory, `stale-owner-${randomUUID()}.json`), 'wx', 0o600);
    try { writeSync(history, bytes); fsyncSync(history); } finally { closeSync(history); }
    assert.ok(sameFile(before, lstatSync(lock)) && readRegular(lock, directory).equals(bytes), 'Lock changed before recovery unlink');
    unlinkSync(lock); lockFd = openSync(lock, 'wx', 0o600); staleOwner = owner;
  }
  const journalPath = path.join(directory, 'journal.jsonl');
  const session = randomUUID(), digest = sha(canonical({ identity, files: expected, tag: mutationTag }));
  let fd, ownerStat, closed = false, blocked = false, resolved = false;
  const active = new Set(), events = [], bindings = new Map();
  const append = event => {
    const row = { ...event, session, at: new Date().toISOString() };
    writeSync(fd, `${JSON.stringify(row)}\n`); fsyncSync(fd); events.push(row); return row;
  };
  try {
    writeSync(lockFd, JSON.stringify({ pid: process.pid, session, hostname: hostname(), identityDigest: digest })); fsyncSync(lockFd); ownerStat = fstatSync(lockFd);
    stateDirectory(directory);
    let before;
    try { before = lstatSync(journalPath); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (before) {
      assert.ok(before.isFile() && !before.isSymbolicLink(), 'Journal must be a regular file');
      assert.equal(path.dirname(realpathSync(journalPath)), directory, 'Journal escapes selected root');
    }
    fd = openSync(journalPath, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND
      | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
    assert.equal(path.dirname(realpathSync(journalPath)), directory, 'Journal escapes selected root');
    assert.ok(fstatSync(fd).isFile() && sameFile(fstatSync(fd), lstatSync(journalPath)), 'Journal identity differs');
    if (before) {
      assert.ok(sameFile(before, fstatSync(fd)), 'Journal changed while opening');
      const text = readFileSync(fd, 'utf8'); assert.ok(text.endsWith('\n'), 'Truncated journal requires inspection');
      events.push(...text.trim().split('\n').map(line => JSON.parse(line)));
      assert.equal(events[0]?.identityDigest, digest, 'Transaction identity/files changed');
      for (const row of events.filter(row => row.kind === 'RELEASE_BOUND')) {
        id(row.releaseId); assert.ok(typeof row.tag === 'string' && row.tag.length, 'Invalid release binding');
        assert.ok(!bindings.has(row.tag) || bindings.get(row.tag) === row.releaseId, 'Conflicting release ID binding');
        bindings.set(row.tag, row.releaseId);
      }
    }
    if (!events.length) append({ kind: 'IDENTITY', identityDigest: digest, identity, files: expected });
    if (staleOwner) append({ kind: 'OWNER_RECOVERED', previousSession: staleOwner.session, previousPid: staleOwner.pid });
    append({ kind: 'SESSION_STARTED' });
  } catch (error) { if (fd !== undefined) closeSync(fd); closeSync(lockFd); unlinkSync(lock); throw error; }
  const apiRoot = `repos/${repository}`;
  function readFailure(phase, error) {
    const diagnostic = safeFailure(error);
    append({ kind: 'READ_FAILURE', phase,
      ...(diagnostic.code ? { errorCode: diagnostic.code } : {}), ...(diagnostic.status ? { httpStatus: diagnostic.status } : {}) });
  }
  async function freshRead(endpoint, { phase, optional = false, binary = false, maxBuffer } = {}) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const separator = endpoint.includes('?') ? '&' : '?';
      try {
        return await gh(['api', `${apiRoot}/${endpoint}${separator}_reader_nonce=${randomUUID()}`,
          ...(binary ? ['-H', 'Accept: application/octet-stream'] : []), '-H', 'Cache-Control: no-cache'],
        { timeout: 45_000, ...(binary ? { encoding: null, maxBuffer } : {}) });
      } catch (error) {
        if (optional && error.status === 404) return null;
        readFailure(phase, error);
        if (!transientRead(error) || attempt === 2) throw Object.assign(new Error('Fresh GitHub read unavailable; no write authorized'), safeFailure(error));
      }
    }
  }
  async function read(endpoint, optional = false) {
    const value = await freshRead(endpoint, { phase: 'METADATA_GET', optional });
    try { return typeof value === 'string' ? JSON.parse(value) : value; }
    catch (error) { readFailure('METADATA_JSON', Object.assign(new Error('Invalid metadata JSON'), { code: 'JSON_PARSE_ERROR' })); throw new Error('Invalid metadata JSON'); }
  }
  function readValidation(phase, operation) {
    try { return operation(); } catch (error) { readFailure(phase, error); throw error; }
  }
  async function pages(endpoint) {
    const all = [], ids = new Set();
    for (let page = 1; page <= 100; page++) {
      const rows = await read(`${endpoint}?per_page=100&page=${page}`);
      readValidation('METADATA_VALIDATION', () => {
        assert.ok(Array.isArray(rows) && rows.length <= 100, 'Invalid GitHub page');
        for (const row of rows) { id(row.id); assert.ok(!ids.has(row.id), 'Repeated GitHub page/ID'); ids.add(row.id); all.push(row); }
      });
      if (rows.length < 100) return all;
    }
    throw new Error('GitHub pagination incomplete');
  }
  async function full(release) {
    id(release.id); const assets = await pages(`releases/${release.id}/assets`);
    readValidation('METADATA_VALIDATION', () => {
      const names = new Set();
      for (const asset of assets) {
        safeName(asset.name); assert.ok(!names.has(asset.name), 'Duplicate remote asset name'); names.add(asset.name);
        assert.ok(['uploaded', 'starter'].includes(asset.state), 'Unsupported incomplete remote asset state');
      }
    });
    return { ...release, assets };
  }
  function reconcile(release) {
    const terminal = new Set(events.filter(row => ['CONFIRMED', 'RECONCILED'].includes(row.status)).map(row => row.actionId));
    for (const start of events.filter(row => row.status === 'STARTED' && !terminal.has(row.actionId) && row.session !== session)) {
      if (start.action === 'CREATE' ? start.body.tag_name !== mutationTag : start.tag !== mutationTag) continue;
      const end = events.find(row => row.actionId === start.actionId && row.status === 'UNCONFIRMED');
      const settled = end?.settled || events.some(row => row.kind === 'OWNER_RECOVERED' && row.previousSession === start.session);
      let conclusion;
      if (start.action === 'UPLOAD' && start.releaseId === release?.id) {
        const asset = release?.assets.find(item => item.name === start.file.name);
        if (asset && matches(asset, start.file)) conclusion = 'EXACT_REMOTE_BYTES';
        else if (!asset && settled) conclusion = 'SETTLED_REMOTE_ABSENT';
        else if (asset?.state === 'starter' && settled) conclusion = 'OWNED_STARTER_REQUIRES_EXPLICIT_CLEANUP';
      } else if (start.action === 'CREATE' && !release && settled) conclusion = 'SETTLED_REMOTE_ABSENT';
      else if (start.action === 'CREATE' && release && Object.entries(start.body).filter(([key]) => key !== 'make_latest').every(([key, value]) => release[key] === value)) conclusion = 'EXACT_RELEASE';
      else if (start.action === 'PATCH' && release?.id === start.releaseId) {
        if (Object.entries(start.body).filter(([key]) => key !== 'make_latest').every(([key, value]) => release[key] === value)) conclusion = 'EXACT_RELEASE';
        else if (settled && start.beforeMetadataHash && metadataHash(release) === start.beforeMetadataHash) conclusion = 'KNOWN_NOT_APPLIED';
      }
      else if (start.action === 'DELETE' && release?.id === start.releaseId) {
        if (!release.assets.some(asset => asset.id === start.assetId || asset.name === start.previousAsset?.name)) conclusion = 'ASSET_ABSENT';
        else if (settled && start.previousAsset && release.assets.some(asset => asset.id === start.assetId
          && sha(canonical(asset)) === start.previousAssetHash)) conclusion = 'KNOWN_NOT_APPLIED';
      }
      assert.ok(conclusion, 'Historical unknown write not closed by fresh complete remote state');
      append({ kind: 'ACTION', status: 'RECONCILED', actionId: start.actionId, conclusion,
        ...(conclusion === 'OWNED_STARTER_REQUIRES_EXPLICIT_CLEANUP' ? { starter: release.assets.find(asset => asset.name === start.file.name) } : {}) });
    }
  }
  const writable = () => { assert.ok(!closed && resolved && !blocked, 'Transaction writes blocked; resolve fresh state in a new session'); };
  async function write(action, details, operation) {
    writable(); const actionId = randomUUID(); append({ kind: 'ACTION', status: 'STARTED', actionId, action, tag: mutationTag, ...details });
    const promise = (async () => {
      try { const result = await operation(); append({ kind: 'ACTION', status: 'CONFIRMED', actionId, action }); return result; }
      catch (error) {
        blocked = true; const diagnostic = safeFailure(error);
        append({ kind: 'ACTION', status: 'UNCONFIRMED', actionId, action, settled: true,
          ...(diagnostic.code ? { errorCode: diagnostic.code } : {}), ...(diagnostic.status ? { httpStatus: diagnostic.status } : {}) });
        throw Object.assign(new Error(`${action} unconfirmed; writes stopped until a new session inspects remote state`), diagnostic);
      }
    })();
    active.add(promise); try { return await promise; } finally { active.delete(promise); }
  }
  async function rest(method, endpoint, body) {
    const result = await gh(['api', `${apiRoot}/${endpoint}`, '--method', method, '--input', '-'], { input: JSON.stringify(body ?? {}), timeout: 45_000 });
    return result ? (typeof result === 'string' ? JSON.parse(result) : result) : null;
  }
  function bindRelease(tag, releaseId) {
    releaseId = id(releaseId);
    if (bindings.has(tag)) assert.equal(bindings.get(tag), releaseId, 'Release ID differs from durable binding');
    else { append({ kind: 'RELEASE_BOUND', tag, releaseId }); bindings.set(tag, releaseId); }
  }
  async function resolve(tag, { releaseId } = {}) {
    assert.ok(!closed && typeof tag === 'string' && tag.length); let release;
    if (releaseId !== undefined) releaseId = id(releaseId);
    if (releaseId !== undefined && bindings.has(tag)) assert.equal(releaseId, bindings.get(tag), 'Explicit release ID differs from durable binding');
    releaseId ??= bindings.get(tag);
    if (releaseId !== undefined) release = await read(`releases/${id(releaseId)}`);
    else {
      release = await read(`releases/tags/${encodeURIComponent(tag)}`, true);
      if (!release) { const matches = (await pages('releases')).filter(row => row.tag_name === tag); assert.ok(matches.length <= 1, 'Ambiguous release tag'); release = matches[0] ?? null; }
    }
    if (release) { assert.equal(release.tag_name, tag, 'Release ID/tag mismatch'); bindRelease(tag, release.id); release = await full(release); }
    mutationTag ??= tag;
    if (tag === mutationTag) { reconcile(release); resolved = true; mutationReleaseId = release?.id; }
    return release;
  }
  async function create(body) {
    assert.equal(body.tag_name, mutationTag, 'Create must match transaction tag');
    assert.ok(!bindings.has(body.tag_name), 'Release is already bound; do not create again');
    assert.equal(body.draft, true, 'Create only a draft'); assert.equal(body.make_latest, 'false', 'Create must not change Latest');
    return write('CREATE', { body }, async () => { const release = await rest('POST', 'releases', body); id(release.id); assert.equal(release.tag_name, body.tag_name); bindRelease(body.tag_name, release.id); mutationReleaseId = release.id; return full(release); });
  }
  async function patch(release, body) {
    target(release);
    assert.ok(body.make_latest === 'false' || (body.make_latest === 'true' && /^v\d+\.\d+\.\d+$/.test(mutationTag)
      && (!identity.manifest || identity.manifest.product === 'mobile')), 'Only a mobile version may become Latest');
    const before = await full(await read(`releases/${release.id}`));
    assert.equal(metadataHash(before, false), metadataHash(release, false), 'Release metadata drift before PATCH');
    return write('PATCH', { releaseId: release.id, body, beforeMetadataHash: metadataHash(before) }, async () => {
      const result = await rest('PATCH', `releases/${release.id}`, body); assert.equal(result.id, release.id);
      for (const [key, value] of Object.entries(body)) if (key !== 'make_latest') assert.equal(result[key], value, 'PATCH response differs');
      return full(result);
    });
  }
  function target(release) {
    assert.equal(release.tag_name, mutationTag, 'Write targets another release tag');
    assert.equal(release.id, mutationReleaseId, 'Resolve the intended release ID before writing');
  }
  async function performUpload(release, file, replacingAuthenticatedFeed = false) {
    target(release);
    if (!persistent && !expected.some(item => item.name === file.name)) {
      safeName(file.name); assert.match(file.sha256, /^[a-f0-9]{64}$/); assert.ok(Number.isSafeInteger(file.bytes) && file.bytes > 0);
      expected.push({ name: file.name, bytes: file.bytes, sha256: file.sha256 });
    }
    const reviewed = expected.find(item => item.name === file.name); assert.ok(reviewed && canonical(reviewed) === canonical({ name: file.name, bytes: file.bytes, sha256: file.sha256 }), 'Unreviewed upload');
    const current = await full(await read(`releases/${id(release.id)}`));
    const existing = current.assets.find(asset => asset.name === file.name);
    if (existing) { assert.ok(matches(existing, file), 'Existing asset differs or is incomplete'); return existing; }
    assert.ok(current.draft || replacingAuthenticatedFeed || current.tag_name === 'desktop-stable', 'Published archives cannot receive missing assets');
    const before = lstatSync(file.path); assert.ok(before.isFile() && !before.isSymbolicLink() && before.size === file.bytes);
    const hash = createHash('sha256'); for await (const chunk of createReadStream(file.path)) hash.update(chunk);
    assert.equal(hash.digest('hex'), file.sha256); assert.ok(sameFile(before, lstatSync(file.path)), 'Reviewed upload source changed');
    const url = new URL(current.upload_url.replace(/\{.*$/, ''));
    assert.equal(url.protocol, 'https:'); assert.equal(url.hostname, 'uploads.github.com'); assert.equal(url.port, ''); assert.equal(url.username + url.password, '');
    assert.equal(url.pathname, `/repos/${repository}/releases/${current.id}/assets`); assert.equal(url.search, ''); url.searchParams.set('name', file.name);
    assert.ok(uploadTransport, 'Injected github requires an explicit upload transport');
    return write('UPLOAD', { releaseId: current.id, file: reviewed, previouslyMissing: true }, async () => {
      let token;
      if (!injectedUpload) { token = (await gh(['auth', 'token', '--hostname', 'github.com'], { timeout: 45_000 })).trim(); assert.ok(token && !/[\r\n]/.test(token), 'GitHub token unavailable'); }
      const result = await uploadTransport({ url, file, token, timeout: 600_000, release: current, repository });
      assert.ok(matches(result, reviewed)); id(result.id); assert.ok(sameFile(before, lstatSync(file.path)), 'Upload source identity changed'); return result;
    });
  }
  const upload = (release, file) => performUpload(release, file);
  async function remove(release, asset, replacement) {
    target(release);
    return write('DELETE', { releaseId: release.id, assetId: asset.id, replacement, previousAsset: previousAsset(asset), previousAssetHash: sha(canonical(asset)) }, async () => {
      await rest('DELETE', `releases/assets/${id(asset.id)}`);
      const after = await full(await read(`releases/${release.id}`));
      assert.ok(!after.assets.some(row => row.id === asset.id || row.name === asset.name), 'Deleted asset still present'); return after;
    });
  }
  async function replace(release, file, previousVerifiedAsset) {
    assert.match(file.name, /\.ya?ml$/i, 'Only authenticated update feeds may be replaced');
    writable(); target(release); const current = await full(await read(`releases/${id(release.id)}`));
    const asset = current.assets.find(row => row.name === file.name);
    if (!asset) {
      const owned = events.find(row => row.status === 'STARTED' && row.action === 'DELETE' && row.releaseId === current.id
        && (!previousVerifiedAsset || row.assetId === previousVerifiedAsset.id) && row.replacement && canonical(row.replacement) === canonical({ name: file.name, bytes: file.bytes, sha256: file.sha256 })
        && events.some(end => end.actionId === row.actionId && (end.status === 'CONFIRMED'
          || (end.status === 'RECONCILED' && end.conclusion === 'ASSET_ABSENT'))));
      const initial = !previousVerifiedAsset && !release.assets?.some(row => row.name === file.name)
        && (current.draft || current.tag_name === 'desktop-stable');
      assert.ok(owned || initial, 'Missing feed has no authenticated replacement journal');
      return performUpload(current, file, true);
    }
    if (asset && matches(asset, file)) return asset;
    assert.ok(asset && previousVerifiedAsset && asset.state === 'uploaded' && asset.id === previousVerifiedAsset.id
      && asset.name === previousVerifiedAsset.name && asset.size === previousVerifiedAsset.size
      && asset.digest === previousVerifiedAsset.digest && /^sha256:[a-f0-9]{64}$/.test(asset.digest), 'Authenticated previous asset differs');
    // Only the caller's production consumer can authenticate the previous feed.
    const after = await remove(current, asset, { name: file.name, bytes: file.bytes, sha256: file.sha256 }); return performUpload(after, file, true);
  }
  async function cleanupStarter(release, assetId, expectedFiles = expected) {
    writable(); target(release); assert.ok(persistent, 'Starter cleanup requires a persistent owned journal');
    const current = await full(await read(`releases/${id(release.id)}`)); const asset = current.assets.find(row => row.id === id(assetId));
    assert.ok(asset && asset.state === 'starter' && !asset.digest, 'Only an incomplete starter can be explicitly cleaned');
    const file = expectedFiles.find(row => row.name === asset.name);
    assert.ok(file && asset.size === file.bytes && expected.some(row => canonical(row) === canonical({ name: file.name, bytes: file.bytes, sha256: file.sha256 })), 'Starter differs from reviewed files');
    const owned = events.find(start => start.status === 'STARTED' && start.action === 'UPLOAD' && start.session !== session
      && start.releaseId === current.id && start.previouslyMissing && start.file.name === asset.name && start.file.bytes === asset.size
      && events.some(end => ((end.actionId === start.actionId && end.status === 'UNCONFIRMED' && end.settled)
        || (end.kind === 'OWNER_RECOVERED' && end.previousSession === start.session))
        && Date.parse(asset.created_at) >= Date.parse(start.at) - 1000 && Date.parse(asset.created_at) <= Date.parse(end.at) + 1000));
    assert.ok(owned && events.some(row => row.actionId === owned.actionId && row.status === 'RECONCILED'
      && row.starter?.id === asset.id && row.starter.created_at === asset.created_at
      && row.starter.name === asset.name && row.starter.size === asset.size && !row.starter.digest), 'Starter is not a settled failed upload owned by this journal');
    return remove(current, asset);
  }
  async function close() {
    if (closed) return; closed = true; await Promise.allSettled([...active]); append({ kind: 'SESSION_CLOSED' });
    const owner = JSON.parse(readRegular(lock, directory));
    assert.equal(owner.session, session, 'Lock owner changed');
    assert.ok(sameFile(ownerStat, lstatSync(lock)), 'Lock identity changed');
    closeSync(fd); closeSync(lockFd); unlinkSync(lock); if (!persistent) rmSync(directory, { recursive: true });
  }
  async function publicCommit(commit) {
    assert.match(commit, /^[a-f0-9]{40}$/); const result = await read(`commits/${commit}`);
    assert.equal(result.sha, commit, 'Public commit differs'); return result.sha;
  }
  async function download(asset, { maxBytes = 20 * 1024 * 1024 } = {}) {
    let bytes;
    try {
      id(asset.id); assert.ok(Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= 20 * 1024 * 1024, 'Invalid metadata download bound');
      assert.ok(Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= maxBytes, 'Asset exceeds metadata download bound');
      assert.match(asset.digest, /^sha256:[a-f0-9]{64}$/);
    } catch (error) { readFailure('ASSET_VALIDATION', error); throw error; }
    const text = await freshRead(`releases/assets/${asset.id}`, { phase: 'ASSET_GET', binary: true, maxBuffer: asset.size + 64 * 1024 });
    try {
      bytes = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
      assert.equal(bytes.length, asset.size, 'Downloaded asset length differs'); assert.equal(`sha256:${sha(bytes)}`, asset.digest, 'Downloaded asset hash differs');
    } catch (error) { readFailure('ASSET_VALIDATION', error); throw error; }
    return bytes;
  }
  return { resolve, create, patch, upload, replace, cleanupStarter, close, publicCommit, download, journalPath };
}
