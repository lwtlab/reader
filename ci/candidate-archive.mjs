import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, rmSync, appendFileSync, openSync } from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** Bounded read-only artifact download; never print a redirect URL or stderr. */
export async function downloadCandidateArchive(artifact, output) {
  assert.ok(Number.isSafeInteger(artifact.id) && artifact.id > 0);
  assert.match(artifact.digest ?? '', /^sha256:[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 9 * 1024 ** 3);
  // Establish ownership before starting transport. An existing output must never
  // be removed by the failure path of a fresh download.
  const fd = openSync(output, 'wx', 0o600);
  const destination = createWriteStream(output, { fd, autoClose: true });
  const child = spawn('gh', ['api', '-H', 'Cache-Control: no-cache', `repos/lwtlab/reader/actions/artifacts/${artifact.id}/zip`],
    { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  const done = new Promise(resolve => { child.once('error', () => resolve(-1)); child.once('close', code => resolve(code)); });
  let stderrBytes = 0;
  child.stderr.on('data', chunk => {
    stderrBytes += chunk.length;
    if (process.env.RUNNER_TEMP && stderrBytes <= 64 * 1024) appendFileSync(path.join(process.env.RUNNER_TEMP, 'reader-private-build.log'), chunk, { mode: 0o600 });
  });
  let bytes = 0;
  const hash = createHash('sha256');
  const meter = new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    if (bytes > artifact.size_in_bytes) return callback(new Error('Artifact size exceeded'));
    hash.update(chunk); callback(null, chunk);
  } });
  const timer = setTimeout(() => child.kill('SIGKILL'), 10 * 60_000);
  try {
    await pipeline(child.stdout, meter, destination);
    assert.equal(await done, 0, 'Artifact download failed');
    assert.equal(bytes, artifact.size_in_bytes, 'Truncated artifact download');
    assert.equal(`sha256:${hash.digest('hex')}`, artifact.digest, 'Artifact digest changed');
  } catch (error) {
    child.kill('SIGKILL'); await done;
    rmSync(output, { force: true }); throw error;
  } finally { clearTimeout(timer); }
}

/** Flat, exclusive extraction; Python is isolated from maintainer environment. */
export function extractCandidateArchive(archive, output, kind) {
  assert.ok(['encrypted', 'qualified'].includes(kind));
  mkdirSync(output, { mode: 0o700 });
  try {
    execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', `
import os,pathlib,re,stat,sys,zipfile
root=pathlib.Path(sys.argv[2]); kind=sys.argv[3]
with zipfile.ZipFile(sys.argv[1]) as archive:
 entries=archive.infolist(); assert 1<=len(entries)<=70
 seen=set(); total=0
 for entry in entries:
  name=entry.filename
  assert re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,159}',name)
  assert not name.endswith('.') and not re.match(r'(?i)^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:[.]|$)',name)
  assert name.casefold() not in seen;seen.add(name.casefold())
  assert not entry.is_dir() and not entry.flag_bits&1 and stat.S_IFMT(entry.external_attr>>16) in (0,stat.S_IFREG)
  assert entry.compress_type in (zipfile.ZIP_STORED,zipfile.ZIP_DEFLATED)
  assert 0<entry.file_size<=4*1024**3
  total+=entry.file_size;assert total<=8*1024**3+1024**2
  if kind=='encrypted':
   assert name in ('retention.json','index.enc.json','cloud-index.enc.json') or re.fullmatch(r'payload-[0-9]{2}[.]bin',name)
  else:
   assert name=='SHA256SUMS' or re.fullmatch(r'Reader-[A-Za-z0-9._-]+[.](dmg|zip|exe|AppImage|deb|blockmap)',name) or re.fullmatch(r'desktop-[A-Za-z0-9._-]+[.](json|yml)',name)
  if name.endswith('.json'):assert entry.file_size<=512*1024
  count=0
  with archive.open(entry) as source,open(root/name,'xb') as target:
   os.chmod(root/name,0o600)
   while True:
    chunk=source.read(1024*1024)
    if not chunk:break
    count+=len(chunk);assert count<=entry.file_size
    target.write(chunk)
  assert count==entry.file_size
 if kind=='encrypted':assert {'retention.json','index.enc.json','cloud-index.enc.json'}<=seen
 else:assert {'desktop-artifacts.json','sha256sums'}<=seen
`, archive, output, kind], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000, maxBuffer: 4096 });
  } catch (error) { rmSync(output, { recursive: true, force: true }); throw error; }
}
