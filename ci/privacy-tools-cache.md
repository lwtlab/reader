# Fixed public privacy-tool cache

The shared `privacy-tools` action restores only public Go module/build caches and
npm's content-addressed download cache. It never restores an installed scanner,
`node_modules`, application source/output, models, libraries, logs or credentials.
npm's `_logs` directory is explicitly outside the cache selection.

The exact cache key includes native OS/architecture, Node 24.22.0, Go 1.25.0,
Gitleaks 8.30.1, ASAR 3.4.1 and the byte digests of the two dependency locks,
package/module declarations, cache verifier and action. There are no broad restore
prefixes or cross-OS archives. A dependency or preparation-contract change creates
a new cache identity; unrelated application or documentation changes do not. The
tool manifests/locks use explicit LF checkout attributes on every host.

Every job still creates a fresh tool installation. Under a fresh module context,
`go mod download all` checks the locked dependency sums and `go mod verify` checks
downloaded module sources. The context's `go.mod`/`go.sum` must remain identical to
the reviewed inputs. `go install -mod=readonly -trimpath` builds the pinned module
from that context, avoiding the extra latest/deprecation lookup performed by an
`install package@version` command. The installed scanner must report 8.30.1 and its
Go build info must identify Go 1.25.0, the exact upstream version/module sum, native
OS/architecture, disabled CGO and trimmed paths. Replacement modules are refused.

ASAR and all thirteen npm dependencies are installed with `npm ci --ignore-scripts`
from the committed lock and integrity hashes. Fresh package/lock versions, exact
dependency membership, regular package files and the ASAR reader interface are
checked before the tools are exported. A cache hit bypasses none of these steps.
A missing/unavailable cache falls back to ordinary locked downloads/builds. Cache
service save failures remain visible warnings, without skipping tool verification.
Modified Go module sources or mismatched installed tools fail preparation. npm
may recover damaged downloads from the locked registry archive, but the fresh
installation must still satisfy all checks. Cache state never supplies the privacy
gate's verdict. A failed
preparation does not save a cache; a validated cache is saved before later native
QA, so a later application failure does not discard the preparation work.

GitHub Actions' [cache branch scope](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#restrictions-for-accessing-a-cache) remains part of the trust boundary. Main-origin
release jobs may restore the trusted default-branch cache. PR jobs can read that
cache and create caches in their own ref scope; they do not overwrite the main
cache. A cache is an optimization within this existing workflow trust boundary,
not a signed provenance or privacy-acceptance receipt. Restored contents are never
promoted into a candidate or used to approve a payload. The original archive-tool
setup and every actual source/payload scan still run.

Tests include an authored Go module served by a local file proxy: a cold install,
an offline warm install with byte-identical output, and rejection after its cached
source is modified. The fixture uses no private source and no network. Separate
negative controls cover toolchain/module/host drift, modified locks/dependencies,
extra packages and redirected package directories.

```bash
node --test ci/privacy-tools-cache.test.mjs
```

Local validation of the real fixed Gitleaks/ASAR preparation also completed from an
empty cache (14.44 seconds) and a warm cache (1.97 seconds), with fresh installations
and the same checks. These are local preparation measurements, exclude cache
transfer/system package installation, and do not claim a hosted cache-hit receipt
or new application qualification. Older immutable execution refs continue using
their pinned action until separately reviewed; changing main does not rewrite them.
