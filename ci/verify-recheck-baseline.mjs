import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';

// Do not extract or trust a caller-supplied directory merely because its own
// manifest is consistent: it must match the separately approved archive bytes.
export async function verifyRecheckBaseline(archive, directory, approved) {
  assert.match(approved?.archive_digest ?? '', /^sha256:[a-f0-9]{64}$/);
  assert.ok(lstatSync(archive).isFile() && !lstatSync(archive).isSymbolicLink(), 'Baseline archive must be a regular file');
  const digest = createHash('sha256');
  await pipeline(createReadStream(archive), digest);
  assert.equal(`sha256:${digest.digest('hex')}`, approved.archive_digest, 'Baseline archive differs from the reviewed producer');
  // Ignore maintainer Python environment settings (especially PYTHONOPTIMIZE,
  // which would otherwise disable the verifier's assertions).
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', `
import hashlib, os, pathlib, stat, sys, zipfile
def hash_file(file):
 digest=hashlib.sha256()
 while True:
  chunk=file.read(1024*1024)
  if not chunk: return digest.hexdigest()
  digest.update(chunk)
root=pathlib.Path(sys.argv[2]).resolve(strict=True)
with open(sys.argv[1],'rb') as raw, zipfile.ZipFile(raw) as archive:
 before=os.fstat(raw.fileno())
 assert stat.S_ISREG(before.st_mode)
 raw.seek(0)
 original=hash_file(raw)
 assert 'sha256:'+original==sys.argv[3]
 raw.seek(0)
 entries=archive.infolist()
 assert 0<len(entries)<=64
 seen=set(); total=0
 for entry in entries:
  name=entry.filename
  assert name not in ('','.','..') and '/' not in name and '\\\\' not in name and ':' not in name
  assert name.isascii() and name.casefold() not in seen and not name.endswith((' ','.'))
  seen.add(name.casefold())
  assert not entry.is_dir() and not entry.flag_bits&1
  mode=entry.external_attr>>16
  assert stat.S_IFMT(mode) in (0,stat.S_IFREG)
  assert 0<=entry.file_size<=1024**3
  total+=entry.file_size; assert total<=8*1024**3
  file=root/name
  assert file.is_file() and not file.is_symlink() and file.resolve(strict=True).parent==root
  assert file.stat().st_size==entry.file_size
  archived=hashlib.sha256(); actual=hashlib.sha256()
  with archive.open(entry) as source, open(file,'rb') as candidate:
   while True:
    chunk=source.read(1024*1024)
    if not chunk: break
    archived.update(chunk)
   while True:
    chunk=candidate.read(1024*1024)
    if not chunk: break
    actual.update(chunk)
  assert archived.digest()==actual.digest()
 assert 'desktop-artifacts.json' in seen and 'sha256sums' in seen
 local=list(root.iterdir())
 assert len(local)==len(seen) and set(p.name.casefold() for p in local)==seen
 raw.seek(0)
 assert hash_file(raw)==original
 after=os.fstat(raw.fileno())
 assert (before.st_dev,before.st_ino,before.st_size,before.st_mtime_ns,before.st_ctime_ns)==(after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns)
`, archive, directory, approved.archive_digest], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000, maxBuffer: 4096 });
}
