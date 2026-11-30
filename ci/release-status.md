# Desktop release status from Actions metadata

`release-status.mjs` reads the original desktop producer run, **one exact run attempt's jobs**, and its run-wide artifact list. It emits bounded `status.json` and `status.md`, including target-specific compilation, native QA, optional upgrade, final privacy/upload, encrypted unqualified retention and measured stage durations. The output directory must be new; JSON/Markdown are created privately without overwriting earlier attempts.

`desktop-status.yml` automatically runs after a main-branch desktop candidate run
completes and uploads this bounded report for seven days. It has read-only access,
checks out trusted `main` tooling rather than observed-run code, and never reads
private source/logs or artifact contents. Its `workflow_dispatch` accepts a run ID
and exact attempt for an old-run replay. The terminal report preserves a failed
source run as FAIL even when the reporting workflow itself succeeds.

```bash
# Read-only API requests; GITHUB_TOKEN is optional for public metadata.
node ci/release-status.mjs --run 46365309531 --attempt 1 --output /tmp/reader-run-46365309531

# Offline replay of unchanged GitHub REST responses:
# {run: <GET actions/runs/ID>, jobs: <GET actions/runs/ID/attempts/N/jobs>,
#  artifacts: <GET actions/runs/ID/artifacts>}
node ci/release-status.mjs --input /private/snapshot.json --output /private/report
```

The online reader follows pagination within explicit limits (400 jobs, 500 artifacts, 8 MiB per response), permits only GET requests to the fixed repository and retries each read at most three times. It never downloads artifacts or reads private logs. Offline snapshots must contain complete collections and original run/attempt/job bindings; concatenating attempts or selecting only passing jobs is rejected. Preserve the original API responses privately when a replayable receipt is needed.

An optional `--source-ref <40-character SHA> --qa-source-ref <40-character SHA>` records two **caller-declared** source identities. Empty QA defaults to the application SHA. Offline snapshots may instead include `binding: {applicationSourceRef, qaSourceRef}`. Actions' ordinary run response does not expose authoritative private workflow inputs, so the tool never extracts source identity from run titles or presents caller declarations as authenticated provenance. The sealed checkpoint/QA receipts and their byte hashes remain authoritative.

A successful target job requires all recognized native host gates, ordered final privacy and upload steps. A failed or cancelled job remains `FAIL` even if its product assertions or compilation passed. Missing gates, skipped required checks and unknown metadata cannot become passes. An intentionally skipped version-upgrade check remains `SKIPPED`; an absent or unexecuted check remains `NOT_RUN` independently of the other gates. The summary is useful for mixed runs: a successful platform retains its own scope while the overall workflow remains failed. A summary job running inside the workflow can observe workflow state `RUNNING` after all selected platform jobs finish; it must not rewrite that observation to global success.

Artifact metadata is reported as availability, digest, size, expiry and kind. Actions' artifact list is run-wide and has no attempt field; creation inside the selected job's interval is labeled `TIME_WINDOW_ONLY`, never exact attempt proof. A retained unqualified checkpoint stays `encrypted-unqualified` with `qualification: NOT_VERIFIED`. Even an artifact named as a qualified candidate does not prove its bytes, provenance or acceptance. Expired, deleted or unbound artifacts cannot silently supply missing evidence.

Measured preparation and stage durations sum completed Actions step intervals. They help locate repeated compilation/runtime preparation and tail checks, but are not promised savings: independent QA still has its own host/dependency setup. The tool does not assess platform signing, notarization, actual updater acceptance, model quality or publication readiness, and it does not create or extend feedback/evidence/fixture retention. Unrecognized producer contracts require a reviewed adapter rather than treating incomplete historical coverage as a pass.

Regression tests use authored synthetic GitHub-shaped responses:

```bash
node --test ci/release-status.test.mjs
```
