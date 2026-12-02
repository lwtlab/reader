# Reader

Public delivery, website and user guides for [Reader](https://reader.cubbber.com/), across desktop, mobile and the Chrome companion. Application implementation stays in the private source repository.

See [repository maintenance](docs/maintaining.md) for product-scoped publishing, Android compatibility and independently gated website deployment. Website source is in [site/](site/); reviewed download metadata is in [manifests/](manifests/). Installers are Release assets, not Git files. Source pushes do not publish the site, submit a store listing or authorize a Release.

## Desktop delivery

Current published desktop downloads, exact hashes and version are recorded in [download metadata](manifests/channels.json) and the [website](https://lwtlab.github.io/reader/downloads/). macOS arm64/x64 provides DMG/ZIP, Windows x64 provides NSIS/Portable, and Linux x64 provides AppImage/DEB. Chrome Web Store submission remains excluded.

[Windows and Linux desktop builds are experimental](https://lwtlab.github.io/reader/downloads/); compatibility and performance are still being improved. Back up your library before use.

[Current platform signing status](manifests/desktop-signing-status.json): only macOS has Developer ID signatures and accepted Apple notarization. Windows and Linux remain unsigned. Project Ed25519 update metadata authenticates target/version and payload bytes; it does not provide an OS publisher identity or remove Windows Unknown publisher/SmartScreen warnings.

Published 0.26.0 installers keep updates disabled and require a manual installation of the first updater-enabled baseline. New enabled macOS, NSIS and AppImage builds separately request download and restart consent; ordinary Quit does not install. DEB authenticates/downloads before a separately confirmed system-installer handoff. Portable remains manual. The versioned archive and the dedicated production update feed have separate publication steps.

Workflow names alone do not identify a build lane:

New-source desktop candidates default to `include_runtime=true`: the core profile includes the
locked ASR/TTS and media tools without embedding model weights. The producer builds the pinned
native sources on each target, retains original notices, and stages a complete hashed inventory
before packaging. Model downloads remain user initiated. `include_runtime=false` is available
for older source baselines that predate this producer; it does not certify local speech/media
capability. The update profile and all existing final-byte privacy/native acceptance gates remain
`core` and unchanged. Native preparation has a separate bounded hour in the total job budget.
Linux preparation explicitly installs `zstd` to decode the pinned Python notices archive;
Ubuntu 22.04's 7-Zip 21.07 predates Zstandard support. New-source runtime preparation checks
an authored Zstandard frame before downloads or native compilation and retains all original notices.

Native candidates verify frozen source-input and original-notice bytes immediately after submodule
checkout, before installing native tools or Reader dependencies; this early integrity check does not
replace full dependency/notice coverage checks or make a redistribution decision.

Compilation now stops at a three-day dual-recipient encrypted `UNQUALIFIED`
checkpoint. The separate [cloud QA/recovery workflow](ci/desktop-recheck.md)
automatically restores it on native hosts and produces a new exact-attempt
qualified candidate only after all original native, upgrade and final privacy gates.
Reviewed QA-only corrections can retry the checkpoint without recompiling.
Existing diagnostic private keys stay local; a dedicated checkpoint key is scoped
to the main-only `desktop-checkpoints` environment. No qualification publishes or
signs applications or changes production feeds.
[Terminal stage summaries](ci/release-status.md) distinguish compilation from QA,
failed original runs from successful new qualifications, and metadata from byte evidence.
[Fixed Go/npm tools](ci/privacy-tools-cache.md) and [cargo-audit](ci/cargo-audit-cache.md)
reuse only public tool caches with fresh verified installation.
[Native runtime binary caching](ci/native-runtime-cache.md) separately reuses verified native
ASR/TTS/media bytes with trusted producer receipts; other kit resources and all application
acceptance remain fresh. A runtime-only cold/warm diagnostic does not build an application.

The native candidate lane optionally accepts a separate immutable `qa_source_ref` for reviewed
host-test, owned-volume, Windows portable and renderer QA corrections. Both revision inputs use full lowercase 40-character
commit SHAs; empty QA means the application source remains the test source. The public verifier
compares complete tracked path, mode, blob and Gitlink maps and clean HEADs. Only these five
existing regular files may differ in bytes, with unchanged modes:

- `apps/reader/electron/main/appimage-install.test.ts`
- `apps/reader/scripts/desktop-storage-volume.mjs`
- `apps/reader/scripts/desktop-profile-storage-probe.test.mjs`
- `apps/reader/scripts/smoke-desktop-portable.mjs`
- `apps/reader/scripts/smoke-desktop-renderer.mjs`

Runtime, notices, dependency locks, metadata and every other application input must match.
The lifecycle/browser host contracts use the application's fixed Vitest entry in the QA checkout.
Before building, independent QA also runs only its fixed owned-volume Node regression; the original
application Node contract list stays intact. Packaged config-volume and library/review-volume checks
use only `smoke-desktop-storage.mjs` and `smoke-desktop-profile-storage.mjs` from the selected QA
source, with application cwd and an absolute application-owned candidate whose core target and
version match its artifact index. QA-owned/external candidates and arbitrary entries are rejected.
Windows single-file acceptance likewise uses only the fixed `smoke-desktop-portable.mjs` QA entry
on a native Windows host, retaining application cwd and the same candidate binding and timeout.
The fixed `run-window-qa` executor runs only the unchanged `smoke-desktop-window.mjs` entry,
which imports the reviewed renderer helper from the selected QA source. Its executable comes only
from `ci/targets.json` inside the absolute application candidate; redirected executables and extra
arguments are rejected. Checksums are prepared before window QA so the same strict artifact-index
binding applies. Linux retains the existing Xvfb outer wrapper and Openbox readiness/cleanup;
`ci/run-window-qa-linux.sh` invokes only this fixed executor. The window script's 45-second launch
budget and all acceptance assertions remain application-owned and unchanged.
The pinned Rust audit tool is installed after pre-build host checks, immediately before compilation;
the toolchain, checks and their original budgets remain in place.
The explicit dependency directory link (Windows junction) reuses the application dependencies;
there is no second install, file overlay or change to the compilation source.
Both tracked trees are rechecked after execution. Final candidates include `desktop-qa-source.json`
with separate application/QA SHAs, the fixed `allowedChangedPaths` array and actual `changedPaths`.
Imported candidate QA receipts remain unchanged; `desktop-requalification.json` separately records the current cloud QA and immutable checkpoint closure. Compatibility fields in the older receipt identify only whether the original AppImage host test differs. The final privacy
gate scans the receipt before upload. Other contracts, compilation, packaging and native acceptance
continue to use the application checkout and its original source SHA.

| Lane | Scope | Signing and provenance |
| --- | --- | --- |
| `desktop-candidates.yml` on main | Four native core compilation targets, one immutable private source SHA; encrypted UNQUALIFIED checkpoints | No Release; three-day encrypted retention. `verify_upgrade=true` requires reviewed, available immutable [upgrade baselines](ci/upgrade-baselines.json) and a strictly increasing version. Explicit `verify_upgrade=false` is limited to deliberate baseline rebuilding and supplies no cross-version acceptance; the historical 0.26.0 replacement used that exception. Native installer replacement and the separate actual SDK auto-update lane certify different operations. |
| Separate `desktop-recheck.yml` on main | Automatic native QA after compilation/import, or explicit retry without compilation | Main-only checkpoint environment; same native/upgrade/privacy conditions, new seven-day qualified artifact bound to exact run/attempt. Old failures and raw checkpoints are never accepted as qualified producers. |
| Manual `desktop-checkpoint-import.yml` | Import only frozen reviewed qualified packages for migration/recheck | No compilation, signing, release replacement or production approval change; original application/QA identities preserved separately from planned recheck QA. |
| Separate `macos-signed-candidates.yml` | Signs/notarizes approved Mac binaries; does not compile | [Signing tuples](ci/macos-signing-baselines.json) identify exact successful platform jobs, main workflow origins, artifact IDs/digests and source. They must be reviewed into main before dispatch. Existing provenance, expiry, credentials cleanup, native QA and final-byte checks remain mandatory. |
| Separate `authenticate-desktop-updates.yml` | Authenticates exact final update metadata with a project-owned key; does not compile or code-sign applications | [Final update tuples](ci/update-signing-baselines.json) must pin reviewed final native outputs before dispatch. This is separate from platform code signing, uses the protected `desktop-updates` environment, and does not publish the production feed. |
| Separate `desktop-auto-update-acceptance.yml` | Runs actual native upgrades between two authenticated versions; does not build, sign or publish | [Upgrade pairs](ci/auto-update-baselines.json) pin each producer, digest, source and version plus an independent immutable QA runner. Empty approvals fail closed. Each native host preserves system signature checks where applicable, uses synthetic data, and uploads only the privacy-checked upgrade receipt and encrypted diagnostics. |
| `reader-internal-025-builds` full-product producer | Independently pinned tooling/application source; bundled speech plus other products/targets | Protected signing environments; not the core first-release lane. |

For each update-enabled versioned desktop archive, pass every final `desktop-artifacts.json`
entry to `scripts/publish-release.mjs`, including authenticated channel YML and blockmaps as well as
installers. The initial 0.26.0 installer-only attachment selection is historical, not the input list
for future update feeds. The publisher retains and scans these files without weakening its privacy
gate. Only after the immutable versioned archive is public and real upgrade QA qualifies its exact
payload may the private source's `promote-desktop-updates.mjs` promote a target to `desktop-stable`;
it defaults to a read-only plan, verifies archived bytes/source, uploads immutable payloads first and
replaces only the channel last. Neither archive nor update-feed publication may become Android Latest.

## Historical 0.26.0 baseline

The [core 0.26.0 archive](https://github.com/lwtlab/reader/releases/tag/desktop/v0.26.0) has eight installers and twelve attachments, with application/QA source `df4d7deee21fd3722eabb38a17f5990a1872c870`. Its Mac signing/notarization runs were [arm64 45841893369](https://github.com/lwtlab/reader/actions/runs/45841893369) and [Intel 45841936713](https://github.com/lwtlab/reader/actions/runs/45841936713). Windows/Linux were unsigned and every update policy was disabled. Its [acceptance snapshot](manifests/desktop-0.26.0-acceptance.json) retains exact hashes and the maintainer's manual-acceptance skip: unperformed and not passed. Historical evidence does not certify different installer bytes. Conservative source inventories and integrity receipts are not redistribution or publication grants; each actual payload must retain its applicable notices.

Desktop release/PR publication and website deployment were explicitly authorized on 2026-11-27. [Pages deployment](https://github.com/lwtlab/reader/actions/workflows/site-deploy.yml) remains separate from source pushes; [Reader Web](https://reader.cubbber.com/) remains the application/API host. Android Latest stays `v0.22.0`. Private hosted CI is not expected to run; local managed checks and public native CI provide their own evidence, and zero-step hosted failures are not passes.

[Reader Clipper 0.26.4](https://github.com/lwtlab/reader/releases/tag/extension/v0.26.4) is separately published as an official [manual-install ZIP](https://github.com/lwtlab/reader/releases/download/extension/v0.26.4/reader-clipper-v0.26.4.zip), with the compatible desktop version recorded in `extensionUnpacked.desktopVersion`. Its reviewed `extensionUnpacked` download metadata is independent of the still-null `extension` Chrome Web Store channel; no store submission is claimed. Follow the [unpacked installation and manual update guide](site/src/pages/guides/extension.md), and compare the ZIP's SHA-256 with the Release's reader-release.json before loading it. The ZIP is 309271 bytes with SHA-256 `a1bc9ecdf42e91338f1ec6c5a7937cdd0dc7fb5ec7f884b85691f9f01c6ac1da`.

Earlier source851 engineering/signing results are preserved in the [previous immutable preparation record](https://github.com/lwtlab/reader/blob/0d0f62b3598a22bbe9b6713ff3cc51ef47fb8730/README.md#desktop-first-release). Those installers still have their then-known notice gaps and do not prove this correction. Source3f remains withdrawn. Independent portable/core/offline/storage probes continue to use only their explicitly selected immutable artifacts and fail closed on expiry; they are not new builds or acceptance of a new source. Overall failed/cancelled runs and successful platform jobs retain their separate scopes.

## Privacy and diagnostics

Public CI tests delivery tooling with synthetic payloads. Final candidate files, including ASAR contents and external resources, must pass `node scripts/release-privacy.mjs <candidate> --profile desktop --project-dir <ASAR-tools-directory>` before upload. Required tools are Gitleaks 8.30.1, Python 3, `@electron/asar`, and the relevant 7-Zip/squashfs or macOS hdiutil tools. CI installs them through `.github/actions/privacy-tools`. For publishing, `READER_PRIVACY_TOOLS` points to the ASAR tools directory.

Local regression checks also require `PRIVACY_TEST_TOOLS` to point to a directory containing `node_modules/@electron/asar@3.4.1`; the CI privacy-tools action sets this automatically.

Incomplete scans fail. The publisher checks staged asset hashes, notes and metadata before draft upload. Scanner rules, policy and synthetic regressions are exported from private source by `scripts/sync-release-privacy.mjs`; its check prevents drift. A clean pattern scan is not consent to distribute prose, screenshots, audio or user evidence; review attachments separately.

Independent private-source gates are documented in [Reader checks](ci/reader-checks.md). They cover public delivery integration, final-privacy regressions, and the original whole-core source credential scan with its rejection controls. Each has its own source-bound commit status; these checks are separate from Full33 and final installer audits. Their bounded receipts and encrypted diagnostics retain seven days. Private duplicates remain available only through the documented explicit fallback after public execution is qualified.

Private checkout and raw build logs are not public artifacts. Detailed diagnostics are encrypted using `ci/build-logs-public.pem` and retained for three days; the matching private key stays with the maintainer. Candidate artifacts retain their original expiry. Local decryption:

```sh
node ci/decrypt-log.mjs reader-private-build.log.enc.json /secure/path/build-logs-private.pem /secure/path/build.log
```

Runtime JavaScript remains readable in Electron packages. Packaging omits development metadata/source maps; no binary confidentiality claim is made. Production launchers retain the Chromium sandbox. Explicit AppImage compatibility and restricted offline QA that disable it require separate, clearly scoped evidence.

The 0.1.x development chronology, original failures, runs and local observations are retained in [historical candidate notes](README-history-2026-11-01.md). Those dates, temporary paths and credential-pending statements are historical, not current instructions or fresh acceptance receipts.

### Native runtime prerequisites (diagnostic only)

Before a cold four-target candidate build, `runtime-host-probes.yml` can check the
macOS compiler path-mapping contract and Windows Reader media compilation separately.
It accepts an exact private source SHA and runs only by maintainer dispatch on public
runners. Windows uses the explicit MSYS2 UCRT shell; generic Git Bash redirection must
not replace that toolchain. All detailed output remains in encrypted diagnostics.

```bash
gh workflow run runtime-host-probes.yml --repo lwtlab/reader --ref main \
  -f source_ref="$QA_SOURCE_SHA" -f target=all
```

Set `QA_SOURCE_SHA` to the reviewed private source commit first. Targets are `all`,
`darwin-arm64` or `win32-x64`. A green probe is not a candidate, model-quality,
installation, signing, update or release receipt. The existing candidate gates remain
mandatory. Website deployment remains separately gated.

### Failed browser tasks (diagnostic only)

`browser-regression-probes.yml` runs the original `reader-browser-integration` or
`web-spa` task and its fixed diagnostic build prerequisites on Ubuntu 24.04.
The complete original dependency closure (including quick checks), commands, task
environment, full preflight, isolated synthetic storage/Postgres and
owned-process/container cleanup come from the exact private source's existing verifier.
The independent lanes omit unrelated qualification tasks; they produce no full receipt,
do not write commit statuses and cannot replace the mandatory 33-task run.

```bash
gh workflow run browser-regression-probes.yml --repo lwtlab/reader --ref main \
  -f source_ref="$QA_SOURCE_SHA" -f target=both
```

Set `QA_SOURCE_SHA` to the reviewed private source commit. Targets are `both`,
`browser` or `spa`. Detailed logs use the existing maintainer build-log public key
and encrypted-only three-day artifacts; the full verifier's independent key is unchanged.
No screenshots, libraries, source tree or diagnostic plaintext are attached.

`native-tts-arm-diagnostic.yml` separately runs the original Windows ARM64 CPU
compiler command, actual CLI and portable ARM64 PE/cache checks. It uses the existing
isolated source credential boundary and requires credential cleanup before private
execution. Its three-day log is encrypted with the same maintainer build-log key;
the seven-host qualification and its independent key remain unchanged.

```bash
gh workflow run native-tts-arm-diagnostic.yml --repo lwtlab/reader --ref main \
  -f source_ref="$QA_SOURCE_SHA"
```

This diagnostic produces no app candidate or qualification status. Privacy audits
retry ordinary DMG detach at most five times, one second apart, using the same audit
mount. They never force detach; exhausted or unavailable cleanup still fails and
retains the audit workspace. Scanning rules and coverage are unchanged.

Windows native compiler probes use `ci/windows-native-release.cmake` through CMake's
[`CMAKE_TOOLCHAIN_FILE` environment variable](https://cmake.org/cmake/help/latest/envvar/CMAKE_TOOLCHAIN_FILE.html).
It selects Release for real `try_compile`/`try_run` checks, matching the shipped native
configuration. Source path mappings and compiler checks remain enabled. A compiler-privacy
preflight runs before the media/runtime producer; the focused Windows contracts lane uses the
same configuration. Other target candidates can retain their own unchanged source/tooling receipts.

Windows release jobs configure canonical LF Git checkout before reading private source and
initializing pinned native submodules. This preserves byte-matched upstream overlay anchors;
it does not rewrite the pinned Git objects or relax the clean-source check. The actual ASR
overlay preparation now runs before media compilation so checkout drift fails early.

## Bounded release uploads

For interrupted publication, use the persistent `--state-dir` and the [release recovery guide](ci/release-recovery.md).
The shared client uses complete asset enumeration and fixed release IDs; explicit cleanup is limited to journal-owned failed starters.

Version publication and stable promotion accept `--upload-concurrency 1..4`
(default 2). Scans and private staging finish before uploads; feed/channel updates
remain last. A failure stops new work, waits for in-flight writes and records
UPLOADED/UNCONFIRMED/NOT_RUN/REUSED states without retrying writes. Resume verifies
remote size/digest and keeps same-version bytes immutable. Versioned draft recovery
can pin the original `--delivery-sha` while separately recording the current
`publisherToolSha`; a tool fix does not relabel the delivery manifest. The bound is
per invocation: callers sharing one connection must budget the total across processes.
