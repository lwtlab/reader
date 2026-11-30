# Cloud compilation, recovery and candidate qualification

Desktop compilation and native QA are separate workflows. The compiler produces
only a three-day encrypted `UNQUALIFIED` checkpoint. Completion on trusted `main`
automatically starts `desktop-recheck.yml` on the corresponding native hosts.
A failed target does not cancel the other platforms. A successful QA job uploads
a new seven-day qualified candidate, bound to its own run and exact attempt.
No workflow publishes a Release, signs an application, changes a stable feed or
submits a store listing as a consequence of native QA.

```mermaid
flowchart LR
  C[Compile immutable source] --> E[Encrypted checkpoint: 3 days]
  I[Import reviewed qualified bytes] --> E
  E --> Q[Automatic native QA and privacy gates]
  E --> R[Explicit retry with reviewed QA correction]
  R --> Q
  Q --> A[New qualified candidate: 7 days]
  A --> F[Review and freeze exact candidate tuple]
  F --> S[Existing signing / update / publication lanes]
```

`desktop-candidates.yml` retains its original frozen-input, notice, dependency,
host-contract, native compiler and build privacy checks. It prepares the installer
index, then seals/uploads the checkpoint and stops. It does not run packaged QA
or upload a qualified installer. An absent/failed checkpoint cannot be treated as
a successful build handoff. A contracts-only diagnostic dispatches no cloud QA.

`desktop-recheck.yml` accepts only completed, main-branch manual compilation or
reviewed import producers in `lwtlab/reader`. It validates the original exact
attempt's successful ordered steps, unique artifact ID/name, digest and expiry,
then downloads, hashes and safely extracts the flat encrypted archive. Names
include their attempt: `reader-<target>-unqualified-checkpoint-<attempt>`.
It rejects foreign workflows/repositories/branches, incomplete collections,
ambiguous names, links, device paths, truncation and source/attempt drift.

The v2 checkpoint encrypts one small index for two separate RSA recipients.
Existing diagnostic/maintainer keys remain local; the independent checkpoint key
is available only through the `desktop-checkpoints` environment, restricted to
`main`. Its secret is `DESKTOP_CHECKPOINT_PRIVATE_KEY`; the public counterpart is
`ci/checkpoints-public.pem`. Restoration finishes before any application checkout,
dependency installation or host test. The restore process removes the key from its
own environment and never writes it to a file or passes it to application subprocesses.
Native QA also strips CI tokens/secret variables. Public executor files are checked
against the immutable workflow SHA before key import and before qualification.
The environment and each protected job use trusted default-branch code, never the
observed run's checkout. These boundaries follow GitHub's
[workflow_run privilege model](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)
and [environment branch rules](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments).

The selected application checkout remains at the original compiled source SHA.
These native jobs execute maintainer-selected, reviewed private application code
and privileged installers; they are not a sandbox for arbitrary PR binaries. Source
and executor mutation checks detect drift within that trust model, rather than
claiming to isolate hostile same-user native code from its test controller.
An optional independent QA checkout may differ only in the existing five reviewed
QA files; full tracked path/blob/mode/gitlink comparisons and the original host
filters remain enforced. A code/dependency/notice fix still needs compilation.
System installation uses the existing disposable-host checks; ordinary maintainer
Windows/Linux machines cannot be relabeled as disposable by this feature.

QA installs the exact installer, copies the installed application into the fixed
package path, removes the temporary installation, and runs the original service,
window, installer, portable, storage, import, corruption, saved-speech, offline and
applicable upgrade checks with their original individual limits. The public
compiler's frozen `upgrade-baselines.json` and checkpoint `verifyUpgrade` policy
are used; a retry cannot downgrade a required upgrade to baseline rebuilding.
The old baseline's producer, original ZIP and extracted file bytes are rechecked.
No app, media runtime or model is rebuilt or implicitly downloaded in this lane.

After native processes exit, qualification revalidates the original checkpoint
API identity and the original ZIP's receipt, hashes the original payloads again,
and applies the current complete privacy scan. Derived final receipt bytes are
also scanned. Failed cleanup, missing tasks, changed inputs, incomplete scans or
policy mismatch prevent upload. The original checkpoint remains `UNQUALIFIED`;
original failed runs stay failed. A new `desktop-requalification.json` records
separate application/QA/executor identities, checkpoint provenance, ordered tasks,
upgrade policy and scanner policy. Existing imported QA receipts are preserved.

## Retry without compilation

```bash
gh workflow run desktop-recheck.yml --repo lwtlab/reader --ref main \
  -f checkpoint_run=<original-run-id> -f checkpoint_attempt=<exact-attempt> \
  -f target=linux-x64 -f qa_source_ref=<optional-reviewed-40-character-private-SHA>
```

Empty QA keeps the checkpoint's selected QA SHA. An omitted attempt selects the
producer's current attempt once; all subsequent checks use that exact value.
Retries are explicit; failed native tests are not silently retried until green.

A missing/expired three-day envelope fails closed. For migration or rechecking
already qualified installers, `desktop-checkpoint-import.yml` imports only the
reviewed `checkpoint-import-baselines.json` tuples. It validates and hashes the
original qualified artifact, then encrypts the unchanged installer set. It does
not compile, re-sign or relabel application bytes. `qa_source_ref` preserves the
original QA identity; `recheck_qa_source_ref` separately selects a planned reviewed
correction. Import completion automatically starts native QA. This is also the
migration path for historical candidates predating v2 cloud encryption.

## Freeze the new producer for consumers

Qualified artifacts are `reader-<target>-candidate-<attempt>`. A reviewed tuple uses
`producer_kind: "desktop-recheck-v1"`, an explicit `attempt`, the normal exact
run/artifact/source/workflow/digest fields and a closed `requalification` object:

```json
{
  "checkpoint": {
    "kind": "compiled or imported-qualified",
    "run_id": 123, "attempt": 1, "artifact_id": 456,
    "artifact_name": "reader-linux-x64-unqualified-checkpoint-1",
    "archive_digest": "sha256:<64 hex>",
    "workflow_ref": "<40 hex>", "source_ref": "<40 hex>",
    "receipt_sha256": "<64 hex>"
  },
  "qa_source_ref": "<40 hex>",
  "contract_sha256": "<64 hex>",
  "qualification_sha256": "<64 hex>"
}
```

The values above are placeholders, never approvals. Common baseline and non-Mac
update consumers verify the new QA producer's exact attempt, ordered gates,
qualified artifact identity/digest/expiry and the original exact producer execution.
Mac signing also distinguishes the new attempt-qualified name from a raw checkpoint.
A qualification JSON alone is insufficient. The original envelope need not still
be downloadable after its three-day lifetime: successful execution and the reviewed
immutable provenance are retained independently; the new candidate must remain
available under its own lifetime. Old reviewed producer tuples keep their original
rules. Freeze only the intended lane's tuple; test qualification does not replace
production signing/update approvals or published same-version files.

## Local recovery and retention

Legacy v1 maintainer recovery remains available. Verify the original artifact ZIP
and pin `{binding, receiptSha256}` from its separately verified `retention.json`,
then use `retain-candidate.mjs restore <encrypted> <fresh-candidate-dir>
<maintainer-key-file> <expected.json>`. The local `recheck-candidate.mjs` entry
still produces only an `UNQUALIFIED` local result. It cannot fabricate cloud
producer execution or replace an approved candidate. Use new candidate/result
directories for each attempt; existing paths and redirected app parents are refused.

Only exact installers, feeds, blockmaps and fixed metadata are encrypted: no
application source, unpacked apps, dependency trees, model weights, libraries or
plaintext diagnostics. Limits remain 64 files, 4 GiB per file and 8 GiB total.
Encrypted diagnostics retain their separate three-day lifecycle. Terminal
[stage summaries](release-status.md) retain bounded metadata for seven days and
separate compilation from QA; a green reporting workflow never changes a failed
source run. Platform signing, actual updater acceptance and model quality remain
independent evidence. See [tool caching](privacy-tools-cache.md),
[Cargo audit caching](cargo-audit-cache.md) and the publisher's upload-concurrency
options for the other preparation cost controls.
