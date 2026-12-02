# Resume a release without replacing reviewed bytes

The versioned publisher and the private source's stable promoter use the same ID-based
release client. Creation, asset transfer and publication are separate, single writes.
Every release read replaces the embedded asset list with the complete, paginated assets API.
A hidden draft or failed `starter` therefore cannot be mistaken for a missing release/file.
Only Android `vX.Y.Z` releases may become Latest; desktop and extension releases never do.

## Keep the private transaction directory

Use the normal publishing command with `--state-dir /absolute/private/directory`.
If omitted, the command creates a private temporary directory and reports its location.
Keep that directory until delivery is verified; it contains staging, privacy reports and
operation history and must not be attached to a public release or committed.

```sh
node scripts/publish-release.mjs \
  --product extension --version X.Y.Z \
  --source-sha PRIVATE_SOURCE_SHA --delivery-sha PUBLIC_DELIVERY_SHA \
  --notes /absolute/reviewed-notes.md \
  --asset /absolute/reader-clipper-vX.Y.Z.zip \
  --state-dir /absolute/private/extension-release --publish
```

The default without `--publish` remains plan-only. For stable promotion, add the same
`--state-dir` option to `apps/reader/scripts/promote-desktop-updates.mjs` in the private
source repository. Its existing archive, actual-upgrade receipt, Ed25519 and no-downgrade
checks still run. Feed replacement is restricted to the authenticated previous asset;
installers are immutable and feeds transfer after their payloads.

After a failed command exits, repeat it with the same inputs and state directory.
An optional `--release-id ID` selects an already known release and verifies its tag.
The client also remembers the release it created; asset uploads and publication address
that ID directly, without a second tag-based CLI lookup.

The publisher keeps independent, read-only staged files and refuses changed inputs,
identity or staged bytes. Original PASS reports can be reused only when exact file bytes,
scan options, policy, host, scanner binaries and ASAR dependency identity still match.
Changed policy or tools require a real new scan. Original FAIL reports remain FAIL.
A completed immutable published archive can close a lost publication response without
issuing another publication write.

## Incomplete uploads require explicit cleanup

An uncertain write stops new work; already active uploads settle before returning.
The next invocation first checks current remote bytes. Exact complete assets are reused,
missing assets can resume, and collisions or incomplete assets stop publication.
There is no automatic write retry or blanket clobber option.

For a failed upload left in `starter` state, inspect the complete remote assets list and
repeat the command with `--cleanup-starter ASSET_ID`. The client requires a settled failed
upload in this transaction's journal, the same release/name/size and matching creation
window. It refuses foreign starters and complete uploads. It confirms deletion by a fresh
complete list before any replacement upload. A cleanup flag is not permission to delete
an arbitrary attachment.

Same-host locks can be reclaimed only when the recorded owner PID is absent; live,
uninspectable or other-host owners are refused. The old lock and failed attempts remain
in the private history. Do not remove state or logs to turn an interrupted attempt green.

## Verification scope

Fixture tests exercise the production client, real staging/privacy scanner and bounded
upload queue using authored local inputs and controlled transports. They do not publish
an app or certify a new native/signing/installation candidate. A release still needs its
normal exact-payload qualification and independent remote-byte verification.
