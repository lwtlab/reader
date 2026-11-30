# Isolated cargo-audit preparation cache

`cargo-audit-tools` expects the existing Node 24.22.0 and Rust 1.100.0 setup steps.
It restores only the fixed public audit tool's dedicated Cargo `registry`, `git`
and target directories under `RUNNER_TEMP/reader-public-cargo-audit-cache`.
Application `target`, user Cargo home, installed binaries, configuration,
credentials, advisory databases and private logs are outside the cache selection.

The key binds OS/architecture, exact Rust verbose compiler identity including its
commit/host, cargo-audit 0.23.0 and both action/helper source bytes. No fallback key
or cross-host archive is used. A missing/unavailable cache uses the ordinary locked
install; cache-service failures are warnings. Restored path redirects, unexpected
Cargo-home inputs or links leaving the owned tool cache fail preparation.

Every job creates a separate fresh tool installation outside the cache. It runs
`cargo install cargo-audit --version 0.23.0 --locked` with explicit fresh `--root`
and tool-only `--target-dir`, from that temporary installation directory. The
helper removes inherited application target/flags/wrapper/registry overrides,
checks the selected compiler's exact native 1.100.0 identity before and after the
install and requires
the installed regular binary to report exactly `cargo-audit 0.23.0`. Rust public
dependency/object caching saves compilation work without accepting an old global
plugin or an existing installed root. An already installed `stable` alias containing
that exact compiler is accepted; probing does not install a duplicate named alias.

Compiler output remains in `reader-private-build.log`, the same private log sealed
by the existing workflow tail; public output is a fixed preparation result. Failed
installs and version mismatches stay failed. Cache save happens immediately after
tool verification, so later application QA failure does not discard validated
preparation. The existing 20-minute enclosing workflow step budget is retained;
the helper bounds the install subprocess to 19 minutes. No application build or
actual advisory scan is skipped, and subsequent application Cargo commands do not
inherit this tool-only Cargo home/target.

The [same GitHub cache branch scope](privacy-tools-cache.md) applies. Only public
tool inputs and objects enter these caches, never an application qualification or
permission to reuse private compilation outputs.

Cheap authored contract tests cover cold/warm orchestration, fresh installed-root
requirements, wrong compiler/plugin versions, inherited private paths, cache
redirects/credentials and private error capture. No Cargo cold build is required by
these tests. Local read-only checks confirmed Rust 1.100.0 and cargo-audit 0.23.0
are available; this is neither a hosted cache-hit nor a new producer qualification.

```bash
node --test ci/cargo-audit-cache.test.mjs
```
