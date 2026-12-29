# Dependency Updates

Operational playbook for keeping the Holepunch / Bare / Pear stack and the rest of the dependency
tree current. Read this before reviewing a Renovate PR or running a manual sweep.

## What's wired up

- **`renovate.json`** — Renovate config at the repo root. Renovate reads it from the default branch
  (`main`) — `renovate.yml` runs `actions/checkout` with no `ref` — and, with no `baseBranchPatterns`,
  targets that branch too. Release branches get no Renovate PRs; a security bump is backported by
  hand (`build-process.md` → "Branches & releases").
  The `packageRules`, in order:
  - routine `minor`/`patch`/`pin`/`digest` — flagged `automerge: true` (squash). **This has never
    actually fired** — see "Automerge is aspirational" below. The named groups after it override
    back to manual (`automerge: false`).
  - `major` — `dependencyDashboardApproval: true`. Majors are adopted deliberately and several stay
    blocked upstream for months, so they queue on the dashboard as checkboxes instead of opening PRs
    that squat on `prConcurrentLimit` and get re-tested every run. Tick the box when you want one.
  - `engines.npm` — `enabled: false`. The field is a policy floor (npm 11, so the lockfile keeps its
    `libc` metadata — see the `.npmrc` note below), not a dependency to track. Left enabled,
    `rangeStrategy: bump` rewrites it to the latest npm on every release, and because `.npmrc` sets
    `engine-strict` the unmet range is a hard failure: Node bundles npm with a lag (24.20 and 24.21
    ship 11.19.0 while 11.19.1 was current), so PR #305 died in `npm ci` in every job before a test
    ran. To raise the floor deliberately, first move the Node pins in
    `.github/actions/setup/action.yml` and `build-electron.yml` to a release that bundles the target
    npm, then change `engines.npm` in the same PR. `engines.node` stays tracked; CI runs Node 24
    while the floor sits on 22, and a major goes to the dashboard.
  - `pear-runtime` — isolated group, pinned, `prPriority: 10`, `needs-smoke-test` label.
  - `holepunch` — single grouped weekly PR for the whole P2P stack (`b4a`, `corestore`,
    `debounceify`, `hypercore-crypto`, `paparam`, `sodium-native`, `which-runtime`, `brittle`,
    `compact-encoding`, plus `bare-*`, `hyper*`, `pear-*` minus `pear-runtime`).
  - `electron` + `@electron-forge/*` — grouped, `needs-smoke-test`. `@electron/fuses` and the two
    `electron-forge-plugin-*-prebuilds` plugins move with it: each major of theirs requires the
    matching Forge major. Nothing in `test.yml` starts Electron or runs `make`, so a break in the
    preload, a packager hook or a maker passes CI: run the smoke set below, a local `make`, and a
    dev-channel dispatch for the other platforms after any bump on this group.
  - `lint tooling` — `eslint`, `@eslint/js`, `eslint-plugin-jsx-a11y`, `typescript-eslint`, `globals`
    and `knip` in one PR. None of it ships and the `node` job runs all of it, so separate PRs only
    queued separate full test runs. Majors still wait on the dashboard.
  - `hyperdht` — not a Renovate rule but a `~6.36.0` range in `package.json` and the matching
    `overrides` entry. 6.33.0 through 6.35.0 stalled connection setup between same-host peers for
    about 13 seconds (issue #13, fixed in 6.35.1), and a lock refresh had pulled one of them in.
    The range keeps a new minor out of the lock refresh (see below), so it arrives in the
    `holepunch` group PR instead, where the Linux flow shards decide. Move both entries together.
  - `sodium-native` — `allowedVersions: "<5.3.0"`, pinned to 5.2.2 in `package.json` and
    `overrides`. 5.3.0 hands every `crypto_generichash_batch` input to native code unchecked, and
    under Bare a null there kills the process. hyperdht signs an announce over a null token when a
    DHT node answers the lookup without one, so one such reply takes the back end down; 5.2.2 throws
    an error the swarm survives. Raise all three once the hyperdht in use skips replies with no
    token (holepunchto/hyperdht#340) or sodium-native checks its inputs again.
    `test/integration/announce-tokenless-reply.test.js` fails if the crash is back.
  - `udx-native` — not a Renovate rule but an `overrides` entry that points at a tarball of one
    commit of our fork (`ok/udx-native`, prebuilt for all six platforms). It is the registry's
    1.22.x with libudx main plus two changes to BBR: a window budget and a microsecond minimum
    round trip. The registry build keeps its window too small on a path with a short round trip
    and stalls for ten seconds under a busy sender (holepunchto/libudx#342, which has the
    measurements). Upstream plans the same in three steps (libudx #344, #328, then a window
    floor). Drop the override when a udx-native release carries all three **and** measures level
    on the Mac-as-sender Wi-Fi case, where #344 alone stayed at half the fork's rate.
    `test/invariants/udx-native-floor.test.js` fails if a lock refresh puts the registry package
    back.
- **`lockFileMaintenance` bypasses every `packageRules` version cap.** It performs no per-package
  lookup: it deletes the lock and lets npm re-resolve the whole tree against the ranges in
  `package.json`, so `allowedVersions` never runs. A cap that lives only in `renovate.json`
  therefore protects the weekly *update* PRs and not the weekly *lock refresh* PR. Proven: in the
  same week the `holepunch` group PR (#82) correctly held `hyperdht` at 6.32.0 while the
  lock-maintenance PR (#87) resolved it to 6.33.2 and turned all six flow shards red. **Any
  dependency that must not move needs its ceiling expressed in `package.json`** — a `~`/pinned
  range, plus an `overrides` entry to bind transitives. Keep the two identical: npm fails the
  install with `EOVERRIDE` if an override disagrees with a direct dependency, which is the tripwire
  that stops a future range loosening from silently regressing.
- **Releases ship the lock, not the ranges.** `build-electron.yml` installs with `npm ci` and fails
  on any `package-lock.json` change, so a tag builds exactly the tree its commit's CI tested. A caret
  range in `package.json` therefore moves nothing by itself: Electron, the production Bare and every
  transitive advance only when a PR changes the lock — a Renovate group PR (`electron`,
  `holepunch`, `pear-runtime`) or the lock-maintenance PR — reviewed and green. A lock missing some
  platform's optional binding fails that runner's `npm run build`; the invariant
  `test/invariants/release-lockfile-install.test.js` catches it in the PR that drops it.
- **`prConcurrentLimit: 10`** — Renovate's own default. With majors on the dashboard the limit
  rarely binds; it can go to `0` (unlimited) if it ever does.
- **Schedule** — Mondays before 8am Europe/Berlin (00:00 → 06:00 UTC during CEST / → 07:00 UTC
  during CET). Vulnerability alerts run outside the schedule (immediate).
- **`test/raw/holepunch-integration.test.js`** — the merge gate for the `holepunch` group. Spins up
  an in-memory `hyperdht/testnet`, two Corestores in tmp dirs, two Hyperswarms, and asserts
  Hyperdrive + Hyperbee replicate end-to-end across namespaced cores. Runs in ~1s.
- **`test/integration/backup-compat.test.js`** — proves a storage-stack bump (`hypercore`,
  `corestore`, `hypercore-storage`, `rocksdb-native`, `compact-encoding`) still restores the backup
  every release since 1.12.0 wrote; it runs in the `bare` job.
- **`.github/workflows/test.yml`** — four jobs on every PR and on pushes to `main` and `release/**`.
  There are no path filters, so a docs- or config-only PR still runs the full suite including all
  six flow shards and four bare shards: a `node` job (`typecheck` + `lint:ci` + `knip` (advisory,
  `continue-on-error`) + `test:node:core`), a `flow` job (sharded two-peer flow tests), and a `bare`
  job (sharded integration tests). Together they give a Renovate PR its green/red signal.
- **`knip` is advisory for a reason — read its `src/main` rows before acting on them.** Ten of its
  "unused export" rows there are false positives from two shapes its CommonJS analysis cannot
  follow: dependency injection
  (`createMainRequestRouter({ ownedFolderWatchers, looseFileWatchers })` calls
  `startWatcher`/`stopWatcher`/`addLooseWatch`/`removeLooseWatch` on the injected objects) and a
  `require()` inside a function body (`require('./identity-kek.js')` inside `whenReady`,
  `require('./notifications').register(…)`). Deleting one of those "unused" exports breaks the
  watcher API at runtime with a green lint. `knip.json` ignores `src/renderer/platform/global.d.ts`
  (an ambient declaration nothing imports by path). `test/**` is deliberately NOT an entry, so an export whose only reader
  is a test IS reported: that is the A.10 shape (production-dead code kept alive by its test), and
  it must stay visible. A reviewed test seam carries `/** @internal */` above the export, which
  `"tags": ["-internal"]` hides; an unmarked test-only export is a row to review, not to delete. Its
  four `rules` (`dependencies`, `devDependencies`, `binaries`, `unlisted`) are all `off` because
  knip reads neither the Electron Forge packaging graph nor the Bare worker's runtime resolution:
  every build-time and worker-only package reads as unused, and each of the three runtimes resolves
  binaries its own way. Knip is kept for the one question it answers well here — which exports
  nothing imports.
- **`.github/workflows/renovate.yml`** — self-hosted Renovate runner. Fires Mondays at 01:00 UTC and
  on manual `workflow_dispatch`. The cron must fire inside the `renovate.json` schedule window —
  `before 8am Europe/Berlin` gives ~5h of slack to absorb GitHub Actions cron delay (which routinely
  runs 30–90min late). Authenticates via the `RENOVATE_TOKEN` repo secret (a fine-grained PAT —
  required instead of `GITHUB_TOKEN` so PRs opened by Renovate trigger the test workflow).

## Regular cadence

| What | When | Who |
|---|---|---|
| Renovate opens grouped PRs | Mondays automatically | Renovate |
| CI runs typecheck + tests on each PR | on PR open / push | GitHub Actions |
| Review `holepunch` group PR | weekly, fast if green | maintainer |
| Review `pear-runtime` PR | when present, deliberate | maintainer + smoke test |
| Review `electron` PR | when present, deliberate | maintainer + smoke test |
| Security PR | any time, fast-track | maintainer |

## Green-path workflow (the common case)

For the weekly `holepunch` group PR, when CI is green:

1. Open the PR. Renovate auto-includes changelog links per package.
2. Skim the per-package changes. Holepunch repos sometimes ship behavior changes inside minor bumps
   — flag anything that looks like a wire-format or replication change for closer review.
3. Confirm the `Test` workflow ran and is green.
4. Squash-merge.

Total time: ~2 minutes.

## Automerge is aspirational — merge by hand

`automerge: true` is set for routine bumps, but **it has never once fired**. Verified 2026-08-11
across six PRs (#29, #30, #31, #41, #43, #44): every one was merged manually, including three that
sat through two scheduled Renovate runs.

Two independent causes:

1. **GitHub's auto-merge is unavailable here.** It is only offered on PRs that *cannot* be merged
   immediately — blocked by required status checks or required reviews. The `protect-main-release`
   ruleset carries only `deletion` and `non_fast_forward`, no required checks, so every Renovate PR
   is `MERGEABLE`/`CLEAN` the moment it opens and the option never appears. **Enabling the repo's
   `allow_auto_merge` setting alone is a no-op** — it is not the fix.
2. **Renovate's native fallback only runs when the workflow runs**, and that cron is weekly.
   (Timing-consistent hypothesis, not verified in Renovate's logs: `rebaseWhen: behind-base-branch`
   re-rebases the branch on each run, so CI is pending again at the moment automerge is evaluated.)

Either lever would fix it — a more frequent `renovate.yml` cron, or required status checks on
`main`. Both were considered and declined 2026-08-11 in favour of merging by hand. Treat the flag
as intent, not behavior, and don't be misled into thinking a PR will land itself.

## Smoke-test workflow (pear-runtime, electron, anything `needs-smoke-test`)

These changes can break things the integration test does not cover (the Bare worker boot, native
module ABI, OTA, packaging, the UI):

The agent runs the automated part in background mode without asking: on the bump applied to
current `main`, `npm run test:fe s1 s3 s4 s9 s20 s116 s133 s152` — the `fe-macos.yml` smoke set
plus two-peer transfer (s4) and worker restart (s152). Check `node_modules/electron/dist/version`
first: npm 11 can leave the binary undownloaded (`node node_modules/electron/install.js`). The
manual steps below remain for pear-runtime and packaging.

1. `gh pr checkout <num>`
2. `npm ci && npm run start`
3. Two-window smoke:
   - Create a space, generate the invite.
   - In a second instance (different storage path, e.g. `npm run start -- --storage=/tmp/mirall2`),
     accept the invite.
   - Transfer a file. Confirm both peers see it.
   - Quit both, restart both, confirm spaces resume and transfers complete.
4. If pear-runtime: also build at least one platform (`npm run make:darwin` locally) and confirm the
   DMG launches.
5. Merge.

## pear-runtime — extra care

`pear-runtime` is the host process; bumping it can change Bare ABI and break native modules
(`sodium-native`, `bare-fs`, `bare-https`, `bare-os`, `bare-path`, `bare-subprocess`). It is pinned
(no caret) for a reason.

Before merging:
- Read the `pear-runtime` and `bare` release notes for ABI/breaking changes.
- Run a full local `make` for at least one platform.
- If there's a corresponding bump pending in the `holepunch` group (especially `bare-*` packages),
  consider landing them together rather than separately.
- After merging and shipping, watch the OTA channel for crash reports for ~24h before tagging the
  next release.

**The Bare that ships in production rides on `bare-sidecar`'s baked-in prebuild.** Any lockfile
re-resolution — `npm update`, a Renovate lock-maintenance PR, a full lock regen — can therefore bump
the production Bare with no visible change to `bare` in `package.json`. The release build installs
the committed lock, so that bump happens in the PR that changes the lock and nowhere else: review
the `bare-sidecar` diff on every lockfile-only PR, and smoke-test the worker whenever it moves.

**`bare-sidecar` decides two things the app depends on, and a major can move both.** Its runtime
puts a close listener on the host pipe that exits the process at once, and its constructor picks the
default for the child's stdio (`inherit` from 1.0.0; `pear-runtime`'s `run()` passes `pipe`). The
worker takes that listener off as its first act (`claimPipeClose`, `src/worker/connection-lifecycle.js`),
because a closed pipe must end in an orderly stop with the orphaned exit code, and a headless back
end closes the pipe on purpose. Every direct `new Sidecar(…)` names its `stdio`. After a sidecar
bump run `test/flow/listener.test.js`, `test/flow/headless-backend.test.js` and
`test/flow/worker-shutdown.test.js`: they fail on a tree where either assumption moved.

**`bare-pipe` has a floor of 4.4.0, and its own prebuild is the one the worker loads.** The worker's
socket needs `ownerOnly` and `remoteCredentials()`, which arrived in 4.4.0. Bare resolves an addon to
the module's own `prebuilds/<host>/` before any copy linked into `bare-sidecar`, so bumping
`bare-pipe` needs no sidecar rebuild, and every `bare-*` package that depends on it must dedupe to
one copy (`npm ls bare-pipe`). `test/integration/listener.test.js` fails on a tree without the two
APIs. `fd-lock` (the profile lock) is declared for the same reason: it was only transitive.

**`bare-thread` has a floor of 1.4.0, and a thread must be proven on the shipped Bare, not the dev
one.** From 1.4.0 a thread's bundle names its native addons and leaves them on disk, which the Bare
in `bare-sidecar` 0.5.5 (1.33.5) could not load: any thread importing an addon aborted at start
while the same code passed under `bare-runtime` and `test:bare`. `test/unit/thread-start.test.js`
starts one on the sidecar's own binary and fails on a tree where the two disagree. The one copy of
`bare-thread` and `bare-channel` is shared with `brittle` and `bare-worker` (`npm ls bare-thread`).

## hyperdrive — a dev dependency, pinned

No `src` module imports `hyperdrive` (`test/invariants/no-space-drive.test.js`). Production gets it
only through `pear-runtime-updater`, which the OTA path rides and which brings its own version
range. The pinned dev copy (`"hyperdrive": "13.3.3"`) serves the `test/raw` primitive gate and two
integration tests that recreate a retired per-space drive: `identity-store.test.js` (the
participation id equals that drive's key) and `retire-space-drives.test.js` (the migration's
computed blobs key equals Hyperdrive's). A bump that changes Hyperdrive's key derivation fails those
two — which is the point: the migration's port of the derivation has to follow.

## `@react-types/shared` — pinned twin of `react-aria`

`@react-types/shared` is pinned to an exact version in `package.json`
(`"@react-types/shared": "3.36.1"`, no caret). It is not a dependency we chose:
`src/renderer/components/primitives/ActionMenu.tsx` needs the `Node`, `CollectionElement` and
`FocusStrategy` types, and `react-aria` re-exports only `Key` from that package. It must therefore
stay on the exact version the installed `react-aria` resolves for it.

**When Renovate bumps `react-aria` (or `@react-stately/*`), bump `@react-types/shared` in the same
PR** to whatever the new `react-aria` resolves — `npm ls @react-types/shared` after the bump tells
you. Leaving it behind gives the renderer types from one React Aria release against hooks from
another.

`test/invariants/renderer-declared-dependencies.test.js` fails if the renderer imports a package
that `package.json` does not declare, so a dropped declaration is caught; it does not pin the
version, which is what this note is for.

## `chokidar4bare` — the file watcher, pinned

`chokidar4bare` is pinned to an exact version (`"chokidar4bare": "6.0.0"`, no caret). It is the
engine behind every owned-folder, mirror and loose-file watch (`src/worker/watchers/watch-host.js`),
which runs it under Bare on `bare-fs`. The failure a watcher change produces — a folder that
silently stops re-publishing — shows up only where the real watcher runs:
`test/integration/file-watchers-real.test.js`, `test/flow/real-file-watchers.test.js` and the
frontend suite. Bump it deliberately, alone, and run those plus the owner flows and `s35`/`s31`/`s90`
before merging.

Its `bare-fs ^4.8.2` requirement is also the floor of mirall's own `bare-fs` range, so npm hoists
one copy of the native addon. After any bump of either, `npm ls bare-fs` must show a single version
with no copy nested under `chokidar4bare`.

## `hypercore-storage` — undeclared, deep-imported

`hypercore-storage` is not in `package.json`: it arrives as a `corestore` transitive, and
`src/shared/storage/core-purge.js` deep-imports its `lib/keys.js` to write RocksDB range tombstones.
A `corestore` bump can therefore change that key layout with no manifest change — when the holepunch
group moves `corestore`, check `npm ls hypercore-storage` and run the purge tests.

## Security PRs

Renovate's `vulnerabilityAlerts` rule bypasses the weekly schedule. When one shows up:

1. Read the advisory linked in the PR body.
2. If the vulnerable code path is reachable from our app, fast-track: review, run CI, merge
   same-day.
3. If the dep is transitive-only and not on a reachable code path, treat as a normal PR but still
   merge within the week.

## Manual sweep (if Renovate is paused or unavailable)

Run periodically (~every 2 weeks) from a fresh branch:

```sh
# See what's behind
npm outdated

# Bump caret ranges across the Holepunch family in package.json
npx npm-check-updates -f '/^(pear-|bare-|hyper|corestore|b4a|sodium-native|protomux|paparam|which-runtime|brittle|debounceify|hypercore-crypto)/' -u

# Reinstall + verify
npm install
npm run typecheck
npm test
```

Then do the smoke test from the section above before merging. Do **not** include `pear-runtime` in
the auto-bump — handle it deliberately.

## Where to look when something breaks

- Test fails after a `holepunch` bump → check the diff in `node_modules/<pkg>/` against the previous
  version, especially around replication / wire format.
- Typecheck fails after a `@types/*` bump → usually a single API surface change in React/Node
  typings; revert or follow the upstream fix.
- App boots but spaces don't replicate after `pear-runtime` bump → check Bare ABI mismatch in
  `sodium-native` / `bare-fs` (look for `NODE_MODULE_VERSION` errors in the worker log).
- DMG/MSIX build fails after Electron bump → likely `electron-forge` version mismatch; bump
  `@electron-forge/*` together (the `electron` group rule does this).
- Linux deb build fails or `check-deb.sh` reports `chrome-sandbox` not setuid →
  `electron-installer-debian` / `electron-installer-common` moved; the sandbox chmod lives in the
  latter's `copyApplication`.

**Diff a failing test against the no-change baseline before blaming the bump.** A bump's blast
radius is only what it changes — data-layer `node_modules`. If the renderer + harness + scenarios
are byte-identical to `main`, a renderer/harness/test-string failure is pre-existing *by
construction*. Confirm both directions: the headless gate green under the new deps AND a baseline
run (merge-base / `main`) failing the same way WITHOUT them. Read the literal failing key first —
don't let an invocation artifact (comma-split CLI args) masquerade as a code failure.

## One-time setup

To activate the loop on a fresh clone or after rotating credentials:

1. Generate a [fine-grained PAT](https://github.com/settings/personal-access-tokens) scoped to this
   repo only with permissions: contents:write, pull-requests:write, issues:write (required for the
   dependency dashboard issue), metadata:read, workflows:write. Set a long expiry (1y) and add a
   calendar reminder to rotate.
2. Add it as repo secret `RENOVATE_TOKEN` (Settings → Secrets and variables → Actions → New
   repository secret).
3. Trigger the workflow once manually (Actions → Renovate → Run workflow) to confirm it runs
   cleanly. Use `logLevel: debug` for the first run.
4. Renovate detects the existing `renovate.json` and skips the onboarding PR, opening real
   dependency PRs on the next scheduled tick.

## Future work (not done)

- Boot-test job: spawn the Electron app headlessly in CI, confirm the worker reaches "ready". Closes
  the gap that the integration test runs without the actual Bare worker.
- `npm audit` step alongside Renovate vulnerability alerts.
- Renovate `automerge` for pure patch bumps in the `holepunch` group, gated on green CI. Defer until
  the boot-test job exists.
