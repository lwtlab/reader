# Recover a compiled candidate without recompiling

The native producer now prepares the installer index immediately after compilation,
then encrypts and uploads a three-day `reader-<target>-unqualified-checkpoint` **before**
packaged-service and native QA. This preserves expensive compiled bytes when later
QA fails or times out. The normal seven-day candidate upload still requires every
original gate and the final privacy scan. A checkpoint encryption/upload failure is
reported separately; it does not weaken or bypass those gates.

Each installer/feed/blockmap and the fixed metadata set is streamed through
AES-256-GCM; the small key/index envelope uses the existing maintainer RSA public
key. No application source, unpacked app, dependency tree, library, model weights or
plaintext logs are selected. Bounds are 64 files, 4 GiB per file and 8 GiB total.
The checkpoint is not a public download, release candidate, signing baseline or
upgrade approval. Its status is permanently `UNQUALIFIED`, including after recovery.

Recovery runs on a maintainer-controlled machine. **No decryption private key is
added to CI.** First verify the original public workflow SHA, run/attempt, platform
job, successful compilation/checksum/encryption/upload steps, artifact ID, expiry,
archive digest and safe ZIP members. Preserve those original API responses. A name
match alone is insufficient; RSA encryption is not a producer signature. After
verifying the artifact ZIP, privately extract its flat encrypted files into a new
directory. Independently pin the exact `retention.json` SHA-256 in `expected.json`:

```json
{
  "binding": {
    "sourceRef": "<original 40-character application SHA>",
    "qaSourceRef": "<original 40-character QA SHA>",
    "workflowSha": "<original 40-character public executor SHA>",
    "run": 123,
    "attempt": 1,
    "target": "darwin-arm64",
    "buildOutcome": "success",
    "includeRuntime": true,
    "enableUpdates": true
  },
  "receiptSha256": "<independently verified 64-character receipt SHA-256>"
}
```

The example values are placeholders, never a source of approval. Work in a clean
checkout at the application SHA with independently installed frozen dependencies.
Create the `release/core` parent if needed, but leave the target directory absent:

```bash
node ci/retain-candidate.mjs restore /private/encrypted \
  /private/source/apps/reader/release/core/darwin-arm64 \
  /private/maintainer-key.pem /private/expected.json

node ci/recheck-candidate.mjs --source /private/source \
  --expected /private/expected.json --output /private/new-qa-result \
  --baseline /private/verified-baseline --baseline-archive /private/original-baseline.zip
```

The native host/architecture must match. Existing disposable-host/VM requirements
still apply to Windows/Linux system installation; normal workstations must not be
relabeled as disposable. Set the existing explicit `READER_INSTALLER_TEST_DISPOSABLE=1`
only on a suitable host. Linux still needs the original display/runtime tools and
all platforms need the fixed privacy tools. For upgrade QA the original approved
baseline API identity, expiry, ZIP digest and every extracted file are reverified;
local online validation uses `GITHUB_REPOSITORY=lwtlab/reader` and `GITHUB_TOKEN`.
The old and new artifact manifests must match their platforms/profiles and have
strictly increasing versions. A deliberate baseline rebuild instead requires the
explicit `--baseline-rebuild` option and provides no cross-version acceptance.

An optional `--qa-source /private/qa --qa-ref <40-character SHA>` retains the
existing five-file reviewed QA allowance. All compiled inputs, modes, dependency
locks and gitlinks must be identical; a code fix still requires a new build. The
explicit QA dependency link is created only inside this isolated run; do not use
it to install packages or share a writable tree with another active verification.

Recheck installs the original installer using the existing ownership checks,
copies the installed application into the fixed packaged-app path, then uninstalls
and cleans up. It runs service/window/installer/portable/storage/import/offline and
applicable upgrade gates with their original individual timeouts and finishes with
fresh privacy and immutable-byte checks. It never compiles, signs, authenticates
updates or publishes. A failed stage stops later stages; failed cleanup remains a
failure and preserves the owned temporary workspace. Private logs and a new local
result remain separate from the original candidate/QA receipt. Preflight can fail
before this result directory is created. A second attempt needs a fresh restore;
existing candidates, materialized applications and result directories are refused.

This separates compilation from **maintainer-hosted recheck execution**, not into
two automatically resumable cloud jobs. A successful local recheck remains
`UNQUALIFIED` for release automation; the original failed run stays failed. Signing,
authentication, actual updater QA and publication continue to accept only their
existing reviewed qualified producer tuples. Cloud-only resume and promotion of a
rechecked package require a separately reviewed producer/receipt adapter; no raw
checkpoint or local PASS is silently accepted by those consumers.

See [stage status](release-status.md) for exact-attempt metadata and elapsed-time
reports. The separate terminal status workflow runs after the main candidate
workflow completes, or by explicit read-only replay of an old run. It uses trusted
default-branch tooling and never checks out code from the observed run.
