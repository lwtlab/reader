# Public Full verification preparation

These tools prepare the existing Full source-verification host. They do not select or remove
any of its 33 tasks, replace application preflight, qualify an installer, or change a Release.
The frozen execution ref must be reviewed and updated separately before a main-only change
can affect that execution. All actual commands and diagnostics must remain inside the existing
`ci/private-step.mjs` encrypted-log channel; only the bounded JSON receipts are public candidates.

`ci/full-preparation-system-packages.json` is the authoritative unchanged system package set.
`ci/full-preparation-tools/package.json` and its npm lock provide Playwright **1.61.1** for
source-free, tools-only verification. Install that public context with `npm ci --ignore-scripts`;
do not reuse an installed `node_modules` directory or point it at a private application cache.
The host contract is Node 24.22.0, Ubuntu 24.04 x64, and the same PostgreSQL 17.7 Bookworm tag.
Actual image ID and browser versions are recorded, never assumed from the runner image label.

## Commands

All output paths are absolute, fresh, and privately writable. A failed receipt retains the
completed stages and the bounded failing stage code; original logs and failures stay separate.

- `probe --output FILE`: read-only APT version and simulation timing. Existing indexes may be
  stale; this observation never grants installation readiness.
- `system --state DIR --cache-dir EMPTY_DIR --output FILE`: uncached comparison path using
  the [authoritative APT helper](apt-tools-cache.md) for fresh signed index/plan and ordinary
  installation, then the original PostgreSQL pull. APT subphase timings remain in the receipt.
- `docker --output FILE`: the same pull and immutable local-image identity verification, for
  the workflow that already used separate APT plan/cache/install steps.
- `browser-plan --playwright-root DIR --apt-state BASE_INSTALLED_STATE --state FRESH_DIR --output FILE`:
  validate the same-job installed base APT proof, then run the actual locked Playwright CLI's
  `install-deps --dry-run chromium firefox webkit chrome`.
- `browsers --playwright-root DIR --apt-state BASE_INSTALLED_STATE --output FILE`: uncached
  browser comparison. A verified zero-change dry-run may reuse system libraries; known missing
  libraries run the normal Playwright `install-deps`, followed by another successful dry-run.
- `browsers --playwright-root DIR --apt-state BROWSER_INSTALLED_STATE --system-deps-ready --output FILE`:
  verify the separately prepared full browser package profile with no recommendations, repeat
  the real dry-run, and proceed only if it confirms zero changes.

`browser-plan` writes the complete required package array to `FRESH_DIR/required-packages.json`,
not merely the missing subset. `FRESH_DIR/browser-plan.json` records `READY` or `NEEDS_INSTALL`;
the bounded outer receipt also exposes `planStatus`, and `GITHUB_OUTPUT` gets only
`plan_status=READY|NEEDS_INSTALL`.

For `NEEDS_INSTALL`, pass this package array to the APT helper's separate plan with
`--no-install-recommends`, restore only its verified `.deb` cache, and run its ordinary install.
Then use the browser installed state with `--system-deps-ready`. For `READY`, use the base
installed state and the normal `browsers` command, which confirms the result again.
The APT helper owns the single proof format, signed index/source policy, dpkg-after-install
binding and archive hashes. Do not manufacture another proof or relax an old plan after dpkg
changes. APT restore/hash/install failures remain failures.

## Transparent planning boundary

The planning call adds an owned read-only `apt-get` shim **only to that child process's PATH**.
The shim accepts only the exact Playwright 1.61.1 read-only argv
`install -s --no-install-recommends <explicit package names>`, forwards it unchanged to
`/usr/bin/apt-get`, and returns its real stdout/stderr and exit code. A nonce binds one capture
to the same job, helper bytes and browser policy. The helper compares the actual simulation's
`Inst` set with Playwright's exact finite response. Unsupported commands, absent/duplicate
captures, APT errors, inconsistent counts and unrecognised output fail closed. It neither patches
Playwright, reads its private dependency tables, simulates success nor changes global PATH.
The prepared dependency lane captures the full package set again and compares it with the
installed APT proof before accepting a zero-change result.

Browser downloads remain the original Chromium, Firefox and WebKit installations. Chrome uses
its original official stable installation on every run, even when a Chrome executable already
exists. All four engines are actually launched and closed afterward; original application
preflight still runs in Full. No `which`-only readiness or older Chrome substitution is accepted.

APT caches contain only the separate verified public `.deb` payloads. Do not cache preparation
state/indexes, planning shims, `.links`, browser profiles, application `node_modules`, private
source paths, build trees or diagnostics. This change introduces no browser binary cache.

Cold/warm preparation must first be measured on fresh equivalent hosted VMs, with exact run,
attempt, public tools source, versions, archive counts and phase timings. Compare download,
verification and installation costs separately; a second command in one already-prepared VM is
not an end-to-end cache saving. Only after the preparation recipe is frozen should a fresh Full
measure preparation, graph and total time and grant a new source qualification. Neither authored
controls nor a tools-only run can stand in for Full or prove a speedup.
