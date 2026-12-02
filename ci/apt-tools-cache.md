# Public APT download cache for Full preparation

This optimization caches only public Ubuntu `.deb` downloads. It never caches
APT indexes, dpkg state, installed files, `/usr`, private source, Reader/Hear model data,
credentials, logs or application qualification. Every job still performs a fresh
signed repository update, resolves its actual candidate/dependency download
closure, verifies each restored file against that closure, and executes the
ordinary APT installation. No native runtime or application qualification follows
from a cache hit.

The package array is supplied by the caller from the reviewed original Full
package list. Options remain `--yes`, default recommendations and `--no-remove`;
there is no arbitrary APT argument or shell-command input. `--no-remove` is
stricter than the original `-y` invocation: APT must fail at planning if a removal
is required; the helper never silently changes the requested plan. Ubuntu 24.04 amd64 and
arm64 are supported. Package downloads must originate from the Ubuntu archive,
security or ports domains. The hosted runner's exact `mirror+file:/etc/apt/apt-mirrors.txt` transport is
also supported. Its physical, independent regular list is read and hashed into
the per-job snapshot. List entries must be public HTTP(S) Ubuntu archive roots;
only the official priority/arch/codename/component/lang/suite/type metadata is
accepted. Credentials, unknown protocols/origins/paths, filesystem redirects and links are
rejected. APT's logical `mirror+file:.../pool/...` URI is retained verbatim and
accepted only with that validated list binding; it is never relabelled as a
particular selected HTTP mirror. Other local/mirror sources are unsupported.

Existing source authentication overrides, authenticated
repositories, configuration path overrides and inherited APT/DPKG path overrides
are rejected. Signature verification, valid-until and TLS checks remain enabled;
`APT::Update::Error-Mode=any` prevents a failed update silently reusing stale
indexes. Fresh indexes are job-local inputs and never part of the saved cache.

## Two phases

Run as the ordinary hosted runner user with its existing noninteractive sudo
access. The helper uses fixed absolute system tools. Actual installation archives
contain only public debs in an atomically created root-owned
`/var/tmp/reader-public-apt.XXXXXXXXXX/archives` namespace. Only that fresh owned
namespace is made traversable by APT's normal `_apt` user. No private runner/home
ancestor is chmodded, and root is never selected as APT's sandbox user. The exact
namespace inode/device/owner is checked before cleanup on success or failure;
cleanup failure also fails preparation. State/cache stay under physical
`RUNNER_TEMP`, with state mode 0700 and proof files 0600. The private plan directory
is print-only and is never used for actual downloads. Do not place user data in
the public namespace. Default Ubuntu recommendations remain unchanged: the
approved public closure may include distribution data packages such as
`pocketsphinx-en-us`; these are distinct from Reader/Hear's managed models.

```sh
node ci/apt-tools-cache.mjs plan \
  --state "$RUNNER_TEMP/reader-full-apt" \
  --packages-json ci/full-preparation-system-packages.json \
  --output "$GITHUB_OUTPUT"
```

`plan` runs fresh `apt-get update` and `apt-get --print-uris` with explicit
`Acquire::ForceHash=SHA256`, using an empty archives directory. It writes `key`,
`state`, `cache_dir`, `profile_key` and `plan_sha256` step outputs. Use only the exact `key` in the
standard pinned `actions/cache/restore`; do not configure broad restore keys.
Restore **only** `cache_dir`, never the surrounding state directory.

A second independent browser OS-package cache can use the complete package
request captured from the official Playwright CLI (not only simulated `Inst`
lines). Its plan invocation adds the sole supported boolean policy flag
`--no-install-recommends`, matching that official installation policy. Use a
different fresh state/cache directory. Default base preparation retains default
recommendations. The profile and exact cache key bind this policy; install has no
policy override and uses only the original state. No browser CDN binaries are
cached by this helper.

```sh
node ci/apt-tools-cache.mjs install \
  --state "$RUNNER_TEMP/reader-full-apt" \
  --cache-dir "$RUNNER_TEMP/reader-full-apt/cache-debs" \
  --output "$GITHUB_OUTPUT"
```

`install` first requires the original same-job/run/attempt/helper binding,
configuration, signed indexes, dpkg status and dependency closure to be unchanged.
An empty directory is a MISS; an exact complete file set can be a HIT. A partial
set, extra file, directory, symlink, hardlink, unsafe filename or wrong size/SHA256
fails preparation. Cache-service unavailability may use an empty directory and
ordinary downloads; invalid restored content must not be relabelled as a MISS.

Restored bytes are read through no-follow descriptors and SHA256-verified before
copying into the fresh root-owned installation archive. The helper runs normal
APT download-only, independently verifies the completed exact file set, then rebuilds each final
archive member from those verified immutable bytes with root ownership and mode
0644. It rechecks the actual installation archive's size/SHA256, single-link
regular files, owner and permissions before checking state again and running the
original APT install. This does not assume APT's downloaded files already belong
to root; its `_apt`-owned partial directory keeps normal sandbox permissions. The saved directory contains
only those verified `.deb` files. A failed install does not populate a new cache.
The resulting installed proof records the expected post-install dpkg state and
requires the original package request to need no further downloads. It is valid
only while those installed inputs remain unchanged.

The exact download key binds the helper, schema, OS/architecture, APT version,
package request/options and the full resolved URI/filename/size/SHA256 closure.
It identifies untrusted raw public deb bytes, not an installed host or repository
trust receipt. Whole-machine source/keyring/preference configuration is excluded
from this transport key: each job independently validates its fresh signed
configuration and records the full configuration/index/dpkg snapshot, which must
remain unchanged within that job. Different legal fresh configurations may share
identical approved package bytes; changing this job's configuration still fails
`verifyFreshAptState`. Mirrorlist contents remain strictly validated and snapshotted
even when the download closure is unchanged. A newly selected security/updates
version or dependency creates a new key. Runner image version is recorded for
measurement but does not prevent reusing identical public downloads. Fresh index
bytes are checked for state stability but not included in the cache key, so an
unrelated repository update does not evict unchanged package bytes. The v1 flat
cache format is unchanged; the helper content digest separates the revised key
algorithm from old keys. There are no legacy imports or broad restore keys.

## Integration and measurements

The exported `planAptTools({state, packages, noInstallRecommends=false, ...})` and
`installAptTools({state, cacheDir, ...})` implement the same CLI operations.
`aptRequestProfileKey(packages, noInstallRecommends=false)` exposes the same
validated request/profile identity for consumers, without duplicating its hash
algorithm. `verifyFreshAptState(state)` is read-only and returns
`{status:'PASS', phase:'planned'|'installed', key, packages, profileKey, planSha256}`.
Browser OS-dependency reuse must require **installed**, then execute its own real
Playwright dependency dry run. A plan alone does not establish installed libraries.
The `run`, `env` and `paths` function parameters support authored tests; the CLI
has no system-path, package-command or authentication-bypass override.

Receipts separate update, resolution, restored-byte verification, copy,
download-only, completed-byte verification, sealed root import, installation and
owned public namespace cleanup time in milliseconds.
The default real subprocess transport appends tool stdout, stderr and bounded
failure details to the existing `RUNNER_TEMP/reader-private-build.log`, opened
no-follow/nonblocking as a current-user-owned regular, single-link, mode-0600
file. CLI assertion/schema failures also retain their bounded original stack and
cause chain there after job-environment validation; invalid environments and
unsafe log paths receive no diagnostic write. Console failures expose only
a fixed stage code; no raw tool output is printed publicly. Injected authored
transports do not write this log. It is never a cache input.

The plan archives directory accepts only APT's own regular empty `lock` and real
`partial` directory before/after resolution; it is never cleared to manufacture an
empty-directory claim. Any `.deb` or unrelated entry there is rejected. The
`partial` directory may retain APT's `_apt`-owned 0700 permissions. Actual Ubuntu
behavior remains subject to the tools-only hosted diagnostic.

Plan stdout includes only bounded component SHA256 digests for the transport,
per-job configuration and helper, for private workflow diagnostics; raw
configuration or paths are not added. These digests grant no trust or qualification.

Cache-service transfer timing belongs to the calling workflow. Download byte
counts describe the package closure missing from the validated cache, excluding
fresh indexes and cache-service transfers. Do not equate their sum with wall time.

Reuse the existing [public tool cache branch-scope policy](privacy-tools-cache.md):
the writer workflow is public main-origin code and saves only after successful
preparation; Full consumers restore read-only. No native producer receipt is
invented for public distribution downloads. Keep the existing workflow permissions
and cache-ref boundaries; never save private source or job state with the debs.

The authored fake-APT tests model APT's size-only existing-file fast path and prove
that equal-size corruption is rejected before APT sees it. They cover fresh
cold/warm installs, post-install proofs, links/extras, dependency and state drift,
unsafe repositories, failed installs and timing fields. They do **not** establish
hosted APT trust, a hosted cache hit or measured Full speed improvement.

```sh
node --test ci/apt-tools-cache.test.mjs
```

APT 2.8's [archive cache fast path](https://github.com/Debian/apt/blob/2.8.0/apt-pkg/acquire-item.cc#L3308)
accepts an already present file by size; relying on APT to re-hash restored bytes
would be insufficient. The [print-URI implementation](https://github.com/Debian/apt/blob/2.8.0/apt-private/private-install.cc#L145)
defaults to MD5 unless explicitly overridden. Its output alone is not repository
authentication; the fresh signed update and final ordinary installation remain
necessary. See [apt-secure](https://manpages.debian.org/bookworm/apt/apt-secure.8.en.html)
for the Release→Packages→package digest trust chain.

The [runner image configuration](https://github.com/actions/runner-images/blob/main/images/ubuntu/scripts/build/configure-apt-sources.sh)
uses the physical list with Azure/archive/security priority metadata.
[APT 2.8's mirror documentation](https://github.com/Debian/apt/blob/2.8.0/doc/apt-transport-mirror.1.xml)
defines this format. `ArchiveURI` concatenates the original repository URI and
encoded package path before print-URI output, so mirror transport selection is
not an HTTP normalization step. A local, network-disabled Ubuntu24.04.4/apt2.8.3
container diagnostic with an authored local package index confirmed the actual
logical URI schema; the production parser accepted those exact bytes and rejected
unbound/traversal variants. This is a schema diagnostic only: it executed no
signed update, download or install and grants no hosted cache/Full qualification.

The original tools-only run `46833700555/1` remains FAIL: its signed plan passed,
but install rejected a non-traversable private runner ancestor. The public-only
archive namespace addresses that boundary without chmodding private parents.
Authored tests with a real mode-0700 state ancestor verify separate public
archives, intact private permissions, root import before install and cleanup on
success/failure. A new actual hosted cold/warm run is still required; the old
failure is not relabelled as a pass.

Original retained logs show two distinct kinds of MISS. Run `46845505653/1`
correctly had 104 files because it additionally downloaded a new `libssh-4` version,
compared with the 103-file cold run `46836560377/1`. By contrast, controlled run
`46849030029/1` had the exact same 103 records, bytes and plan digest as that cold
run, with the same helper/APT/request/profile, but a different old key because the
key included whole-machine configuration. This change removes only that unrelated
configuration component from the download identity. All original whole jobs
remain FAIL and their actual successful MISS installations retain separate
identities; no old MISS is relabelled as a HIT. A subsequent fresh cold/warm run
measures this recipe independently.
