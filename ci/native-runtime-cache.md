# Native runtime binary cache

`desktop-candidates.yml` defaults to `reuse_native_runtime=true`. Supported source revisions
can reuse native ASR/TTS and media binaries with their complete notices. This cache excludes
model weights, private JavaScript, application source, `node_modules`, build trees, credentials
and diagnostic logs. The rest of the speech kit is staged fresh on every run.

The native identity binds target/backend, relevant recipes and adapters, pinned upstream and
lock inputs, compiler/linker/SDK/ABI details, and the current privacy contract. Application
version and unrelated private source commits do not invalidate identical native inputs. The
original producer source SHA remains recorded when a later application reuses its bytes.
The CI checkout and pinned delivery submodule are separate physical trees; reviewed Windows
toolchain files must match by bytes, while collection and compilation use the same selected file.

The cheap identity probe runs after frozen input verification and native tool setup, before
installing private application dependencies. It uses Node's built-in TypeScript support and
an authored tiny C/C++ project; it needs source files and native tools, not installed app
packages. Identity failure stops before the expensive installation. This ordering does not
skip that installation, complete runtime contracts, compiler privacy controls, fresh kit
preparation or downstream acceptance, including in `runtime_only` diagnostics.

Only a manual run of the fixed workflow on public `main` may write the cache. Before saving,
the workflow prepares and verifies the real runtime, exports the native closure, and scans
the exact compressed archive, both metadata files, and decoded native directory. It separately
scans the small public receipt. Raw scanner reports remain in encrypted diagnostics.

A restore checks the original GitHub run/attempt and ordered successful runtime steps, then
fetches its exact receipt artifact, verifies GitHub digest/size, ZIP CRC and sole member, and
compares all archive/metadata/privacy identities. A later unrelated application failure does
not invalidate already completed runtime checks. Cache metadata alone never grants trust.
Only the subsequent private import and verification can report `HIT`.

GitHub may expose a predecessor step as pending just after its successor starts. The bridge
allows at most four fresh job observations, with 1/2/3-second pauses, only for a unique pending
step with no conclusion in the same exact job. Every required step must ultimately succeed;
missing or duplicate steps, terminal failures and identity changes reject immediately. A finite
failure code identifies the environment, identity, run, job, step or API layer without printing
raw values. This handles a possible visibility gap; it does not reclassify an earlier failed run.

- `MISS`: no exact transport cache exists; compile normally.
- `TRUSTED`: remote provenance and exact bytes verified; import is still pending.
- `HIT`: native bytes imported and verified; skip only media/ASR/TTS compilation.
- `REJECTED`: corrupt bytes, missing receipt or invalid provenance; stop rather than execute them.

The transport key also includes a UTC calendar month (`YYYYMM`). Native identity stays the
same across months, but a new month deliberately starts cold. Receipts retain 90 days, longer
than a month's maximum 31-day reuse window; a continuously hot immutable cache therefore
cannot outlive its receipt through normal expiry. Deleted evidence still fails closed. There
are no partial or cross-platform restore keys. `reuse_native_runtime=false` explicitly selects
an ordinary cold build without reading or writing the cache.

A hit still prepares the remaining resources fresh and runs normal runtime verification.
Application compilation, native QA, final payload scanning, signing and update qualification
remain separate. A cache hit supplies none of those qualifications.

## Cold and warm verification without building an application

After the reviewed workflow and helper source are available, run twice with the same immutable
private source SHA and target. The first run must show a real cold compile and trusted cache
save; the second must prove exact native reuse and fresh remaining staging. Do not describe
synthetic codec tests as this experiment.

```sh
gh workflow run desktop-candidates.yml --repo lwtlab/reader --ref main \
  -f source_ref=<40-character-private-source-SHA> -f target=linux-x64 \
  -f include_runtime=true -f reuse_native_runtime=true -f runtime_only=true
```

`runtime_only=true` stops after runtime preparation/cache verification. It produces no
application installer, application checkpoint, native application acceptance or Release.
Automatic application QA excludes trusted runtime-only runs even when they fail or are cancelled;
failures remain failures of runtime preparation, rather than missing application checkpoints.
Full candidate runs keep `runtime_only=false`. An older source without the helper follows
ordinary compilation and does not claim cache coverage.
