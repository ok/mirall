# Build & release (overview)

How Mirall is built and how updates reach users — the contributor-facing summary. For the
update-system architecture, see [`solution-architecture.md`](./solution-architecture.md) §1 (How the
app ships) and §8 (Update System).

Mirall ships as a standard Electron app that embeds `pear-runtime` as a library — one binary per
platform (`.dmg` / `.msix` / `.AppImage`). Releasing has two stages:

1. **Build** — CI builds the per-platform installers and uploads them to object storage.
2. **Distribute** — each release is promoted to a per-channel Pear Hyperdrive; installed clients
   mirror the new bundle over Hyperswarm and swap it in on the next launch (OTA).

```
tag push (v*)          CI: build-electron.yml            distribution
                       ──────────────────────            ────────────
git push --tags ─→ matrix build (5 archs)
                     ├─ macOS: signed + notarized .dmg
                     ├─ Linux: .deb + .AppImage (unsigned)
                     └─ Win:   .msix (unsigned → signed out-of-band)
                                      ↓
                     installers → object storage → download page (first install)
                                      ↓
                     promoted to the channel's Pear drive → clients OTA-update
```

## Branches & releases

`main` is the repo's **default branch** and the **development trunk**. Feature, fix and chore PRs
target it (GitHub pre-selects it) and squash-merge, so a merged PR becomes exactly one commit (PR
title + PR body), and `Fixes #N` closes its issue on merge. A commit on `main` is not shipped until
a tag carries it.

Each release line has a long-lived **`release/<major>.<minor>`** branch, and every `v*` tag sits on
one. Release branches are never deleted — they record what each line shipped — and the
`protect-main-release` ruleset blocks their deletion and any non-fast-forward push, as it does for
`main`. Two tag rulesets guard `v*` tags: `protect-release-tags` lets only admins create one, and
`lock-release-tags` lets nobody move or delete one. They are separate because a ruleset's admin
bypass covers every rule in it.

**Fixes go upstream first.** A fix merges to `main`, then is cherry-picked with `-x` onto the release
branch through a `backport/<slug>` PR. Only a fix that no longer applies on `main` lands on the
release branch directly (`hotfix/<slug>`), saying so in its PR body, and is forward-ported to `main`
afterwards.

```
# backport a fix merged to main
git worktree add --no-track -b backport/<slug> worktrees/backport-<slug> origin/release/1.11
git -C worktrees/backport-<slug> cherry-pick -x <main-sha>
gh pr create --base release/1.11 --head backport/<slug>
```

A backport PR carries only cherry-picks, several at once when they go to the same release, and is
**rebase-merged**, never squashed: each fix stays its own commit with its `(cherry picked from
commit …)` line, so every commit on the release branch maps to one on `main`. A fix's changelog
entry arrives with its cherry-pick; a wording change to that entry goes in the release-prep PR, not
the backport, so it reaches `main` with the release-prep forward-port.

**Patch release** (e.g. `v1.11.2`): once its fixes are backported, a `release-prep/1.11.2` PR to
`release/1.11` bumps `package.json#version`, dates the `## v1.11.2` heading in `CHANGELOG.md` and
settles that section's wording.
A bump of `package.json#version` also goes into the lock file and the two recordings the command's
tests hold to it, `cli/contract/frames.json` and `cli/examples/status.json`; `cargo test` in `cli/`
fails until it does.
When it has merged and the Test run on the release-branch push is green, tag the branch. The build
refuses a tag whose commit has no green Test run (*Pre-flight gates* below), so a tag pushed early
fails in `resolve`; once Test has passed, re-run that job.

```
git fetch origin && git tag v1.11.2 origin/release/1.11 && git push origin v1.11.2
```

Then forward-port the release-prep commit to `main` in a small PR. If `main`'s `package.json` has
already moved ahead, keep `main`'s version and take only the `CHANGELOG.md` section, placed below any
newer `## v…` heading. The tag gate below reads only the release branch's top heading.

**A patch is cut on demand, not per fix.** Backports collect on `release/x.y` untagged, and a patch
is tagged only when a fix has to reach users before the next minor. Until then, each backported
fix's changelog entry appears in two places:
- the release branch's top `## v<x.y.z+1>` section;
- `main`'s section for the next minor (`## v<x.y+1>.0` / `### Unreleased`), which is where the fix
  ships if no patch is cut.

If the patch is cut, its forward-port moves those entries out of `main`'s minor section into the
patch section, so each fix is announced once.

**Minor release** (e.g. `v1.12.0`): at feature freeze, cut the branch from `main`, stabilise it with
backports, then release-prep and tag exactly as for a patch:

```
git fetch origin && git push origin origin/main:refs/heads/release/1.12
```

`main` keeps taking features during the freeze; they ship with the next minor.

**Launch time before a minor is cut.** On each OS, `node scripts/launch-timing/measure.mjs run --app
<installed app> --label <version> --storage <test profile folder>` launches the previous release
and then the beta ten times each on one test profile, made beforehand by starting the previous
release once with `--storage <folder> --no-updates` and creating a profile and one space there. A
copy of a real data folder does not work: a store refuses to open as a copy. Then
`measure.mjs compare <previous>.json <beta>.json` exits 1 when the beta's median time to "back end
ready" or "spaces list showing" is slower by more than twice the larger interquartile range or 5%,
whichever is larger.

**Measuring an installed build.** Launch, preparation and receiving on the installed build are
measured by the release benchmark in the private `mirall-beta-rig` repo, one committed record per
release; a transfer over a WAN is not covered. Micro-benchmarks of one mechanism
(`scripts/bench-*.mjs`) stay in this repo.

`.github/workflows/pr-base-guard.yml` guards the release branches: a PR based on `release/**` fails
unless its head is `backport/*`, `hotfix/*` or `release-prep/*`. It is an allowlist, so an
unfamiliar branch prefix fails closed. A deliberate exception is unblocked with the `base:release`
label, which should be justified in the PR body. PRs to `main` are not checked.

Renovate reads its config from the default branch and targets it, so dependency PRs land on `main`.
Release branches get no automatic bumps; a security fix is backported by hand like any other.

The **beta** download (the `staging` release channel, a Pear Hyperdrive — see *Release channels &
OTA* below) is a `workflow_dispatch` build: from `main` during normal development, and from the
`release/x.y` branch while a minor stabilises. Channels are build flavors, not branches: `main` and
any `release/*` branch can be built for `dev` or `staging`; `prod` is built only from a `v*` tag on
its `release/<x.y>` branch.

## Changelog — `CHANGELOG.md`

`CHANGELOG.md` is for users scanning a release: it says **what changed and why, never how**. How
a feature works, its setup steps, options and rows belong in the docs.

**Entry shape.** A bold headline states the *what*; at most one or two sentences of *why* or who
it affects follow. An entry is **at most four lines** wrapped at 76 columns. The release summary
paragraph under the date heading is also at most four lines.

**Buckets**, and only these four:
- **Added** — a new capability. A new screen with new functions is Added even when it also takes
  over something from elsewhere (About Mirall took the version info in 1.12).
- **Changed** — an existing behavior or requirement now differs.
- **Fixed** — wrong behavior is now right.
- **Security** — someone could do something they should not have been able to.

**Order.** Added and Changed by user value, Fixed and Security by severity, highest first:
irreversible data loss and code execution, then an app that cannot start or be used, then silent
failures, then wasted disk or time, cosmetic last. Slot a new entry by rank, never append.

**Stays out:** the background engine or worker (users have only ever had one package; name the
visible symptom or drop it), flag-gated work while the flag is off, fixes to something new in the
same release, build, CI, dependencies and tests, and anything already in a shipped section.

**Released sections are frozen.** Only the top `## Unreleased` section is edited. Where a
backported fix's entry goes while a patch is pending is in *Branches & releases* above.

## Workflows

The Actions sidebar sorts by name, so every workflow's `name:` starts with its category: `Test:`
(does the code work), `Release:` (gets a build to users) or `Repo:` (keeps the repository in order).

| Name | File | Runs on |
|---|---|---|
| Test: Core (every PR) | `test.yml` | PRs, pushes to `main` and `release/**`, by hand |
| Test: macOS and Windows (nightly) | `test-platforms.yml` | nightly, by hand |
| Test: UI on macOS | `fe-macos.yml` | PRs touching the UI test harness, by hand |
| Release: Build installers | `build-electron.yml` | `v*` tag (prod), by hand (dev, staging) |
| Release: Attach to GitHub release | `publish-github-release.yml` | by hand, from the release tag |
| Repo: Release branch guard | `pr-base-guard.yml` | PRs to `release/**` |
| Repo: CLA signatures | `cla.yml` | PRs, PR comments |
| Repo: Dependency updates | `renovate.yml` | Mondays, by hand |

Rename the `name:`, not the file. The release gate finds `test.yml` by filename, a dispatch against
an older tag or release branch needs the file to exist there, and a renamed file starts a new run
history.

A temporary probe workflow stays in the sidebar for as long as its runs exist, so delete its runs
along with its branch.

## CI build — `.github/workflows/build-electron.yml`

**Triggers**
- **Tag push `v<version>`** → builds the `prod` channel; version comes from the tag.
- **`workflow_dispatch`** → a maintainer picks `channel` (`dev` / `staging`) and optionally a single
  `platform`. These builds get a unique `<version>-<channel>.<run>` string so every build is
  distinct. `prod` is not a dispatch option: `gh workflow run build-electron.yml -f channel=prod`
  is rejected before a run starts.

**Pre-flight gates** (tag pushes) — the build refuses to start unless:
1. the tag is `v<MAJOR>.<MINOR>.<PATCH>[-<label><N>]` and its commit is on `release/<MAJOR>.<MINOR>`,
2. the tag matches `package.json#version` (no "tagged but forgot to bump"), and
3. the top `## v<version>` heading in `CHANGELOG.md` matches the tag (forces a release note into the
   same commit).

**The command line.** Every package carries the `mirall` command (`cli/`), which the packager
builds for the target itself (`placeCommandLine` in `forge.config.js`, through
`scripts/build/build-cli.mjs`). So a machine that packages needs a Rust toolchain with the target
installed, a local `npm run package` included: `rustup target add "$(node
scripts/build/build-cli.mjs --target <platform> <arch>)"`. The command takes its version from
`package.json` at build time, so it is always the bundle's. After the make,
`scripts/ci/check-command-line.mjs` runs the packaged binary and checks what each system needs of
it: static on Linux, a console program on Windows, signed on macOS.

**Green tests** (tag pushes and `staging` dispatches; `dev` builds are exempt). A tag push and a
dispatch run no tests: `test.yml` runs on pull requests and on pushes to `main` and `release/**`. So
the `resolve` job looks the result up before the build job, and its environment approval, can start:
`scripts/ci/require-green-tests.mjs` reads the `test.yml` runs for the commit being built and
passes only when the latest `push` or `workflow_dispatch` run completed with success. A
`pull_request` run does not count, since it tests the merge into the base and not the commit. No
run, a run still going, and a failed or cancelled run each stop the build with their own message.
A re-run counts through its current result, so a flaked run is recovered with *Re-run failed jobs*
on the Test run and then on `resolve`; a commit with no run gets one with
`gh workflow run test.yml --ref <branch or tag>`. There is no input that skips the gate.
On `main`, merges in quick succession share a run: `test.yml` keeps the run in progress and the
newest one waiting, and cancels those between. A `staging` build of a commit whose run was cancelled
needs `gh run rerun <run id>` first. Pushes to `release/**` and manual runs are never cancelled.
`test/unit/require-green-tests.test.js` pins the decision and
`test/invariants/release-workflow-hardening.test.js` the wiring. Like every check in the workflow
file it guards against a mistake, not against whoever can push the ref (*Release integrity*).

**Release integrity.** The workflow file runs from the ref being built, so whoever can push a ref
can edit any check written in it; the boundary sits outside the repo files:
- **Environments.** The build job runs in `release` (prod; deployable only from `v*` tags) or `beta`
  (dev/staging; only from `main` and `release/*`). Each holds the Apple signing and R2 secrets and
  has a required reviewer, so every build waits for an approval under *Review deployments* before
  it starts. A branch with an edited workflow reaches neither environment. The `UPGRADE_KEY_*` values
  stay repository secrets: they are public `pear://` links built into every installed app.
- **Write-once releases.** A prod upload is a conditional PUT (`--if-none-match '*'`), and an R2
  bucket lock (`released-artifacts`, prefix `desktop/releases/`, indefinite) refuses any overwrite
  or delete of a released object. A released version is never rebuilt: a matrix row that failed
  before its upload is recovered with *Re-run failed jobs* (never *Re-run all jobs*); anything
  else ships as the next version. The signed MSIX is a new key under `win32-x64/signed/`, so the
  lock allows it — once.
- **Least privilege.** The workflow token is `contents: read`; the `resolve` job adds
  `actions: read` for the test-result lookup and the build job does not. Checkouts do not persist
  the token, and expression values reach shell scripts only through `env:`.
- **Pinned inputs.** Every action is pinned to a commit SHA with its version in a trailing comment;
  Renovate's `helpers:pinGitHubActionDigestsToSemver` keeps both current. Build inputs fetched over
  the network go through `scripts/build/lib/fetch-verified.sh`, which refuses a file whose SHA-256
  differs from the pin next to its URL. `test/invariants/release-workflow-hardening.test.js` pins
  all of the above.

**Build matrix**

| Runner | Arch | Output |
|---|---|---|
| `macos-latest` | `darwin-x64` / `darwin-arm64` | `Mirall.dmg` — signed + notarized |
| `ubuntu-latest` / `ubuntu-24.04-arm` | `linux-x64` / `linux-arm64` | `Mirall.deb` + `Mirall.AppImage` — unsigned by convention |
| `windows-latest` | `win32-x64` | `Mirall.msix` — unsigned |

Each job: patch `package.json#version` → `npm ci` → fail if `package-lock.json` changed →
`npm run build` (esbuild bundles the renderer, Tailwind compiles CSS, `tsc --noEmit` typechecks) →
`npm run make:<platform>`:

- **macOS** — `electron-forge make`; `osxSign` + `osxNotarize` run during packaging (wired via env
  in `forge.config.js`) using an Apple Developer ID cert stored in the build environment's secrets.
- **Linux** — `electron-forge make` builds the `.deb` via `@electron-forge/maker-deb`
  (`chrome-sandbox` is recorded setuid root in the package, so the installed app runs with the
  Chromium sandbox on), then `scripts/build/build-app-image.sh` assembles the AppImage from the same
  packaged tree. `scripts/ci/check-deb.sh` asserts the package layout before upload. Both ship
  unsigned by convention. The deb's control `Version` is the CI version with a prerelease label
  rewritten `-beta.N` → `~beta.N` (Debian ordering); the file name follows it. `make:linux` runs the
  deb maker *before* the AppImage script, because forge's `preMake` wipes `out/make`. The deb uses
  xz members (dpkg before Debian 12 cannot read zstd) and turns OTA off (`src/main/install-kind.js`:
  root owns the install, the package manager owns updates). Its menu entry
  (`resources/linux/mirall.desktop.ejs`) starts `/usr/bin/mirall` by full path: `~/.local/bin/mirall`,
  the command-line program, comes first on the session's PATH. The AppImage's launcher is
  `resources/linux/AppRun`, passed to app-builder as `--template` (a file copied into the stage is
  overwritten); it starts Electron as the stock launcher did, sandbox on. The AppImage swaps its
  FUSE runtime for uruntime (`URUNTIME_VERSION` in the script) because current distros lack `libfuse2`. Both use
  `~/.config/mirall/`; a deb install retires any per-user AppImage desktop entry. uruntime runs
  before Electron on every AppImage launch, so the script pins two SHA-256 values per arch: the
  release asset (`URUNTIME_SHA256`, the asset's `digest` in
  `gh api repos/VHSgunzo/uruntime/releases/tags/<v>`) and the runtime after its
  `URUNTIME_MOUNT=0` patch (`URUNTIME_PATCHED_SHA256`, `sha256sum` of the patched file on Linux). A
  bump changes the version and all four hashes in one commit; cross-check the patched hash against
  the first bytes of the next built AppImage.
- **Windows** — `electron-forge make` with `@electron-forge/maker-msix`. The `preMake` hook in
  `forge.config.js` rewrites the 4-part `Version` in `resources/win32/AppxManifest.xml`. CI produces
  the MSIX **unsigned**; it is signed out-of-band by a maintainer (the signing process is internal).

**The shipped tree is the tested tree.** The build installs the committed `package-lock.json` with
`npm ci`, the same install `test.yml` runs, and a `git diff --exit-code` step fails the job if the
lock changed. A dependency reaches a release only through a PR that changed the lock and passed CI.
The one lock serves all five matrix rows: npm 11 records every platform's optional native binding
(esbuild, Tailwind oxide, lightningcss, oxc, `@parcel/watcher`, `bare-runtime`) with its
`os`/`cpu`/`libc`, and installs the host's. If a runner ever fails on a missing binding, the lock is
broken — regenerate it on npm 11 from a clean tree; never delete it in CI.
`test/invariants/release-lockfile-install.test.js` pins the install step, the drift check and the
lock's completeness.

Installers are uploaded to object storage, from which the website's download page serves first
installs.

**GitHub release files.** Once the signed MSIX is uploaded, the release's installers are attached
to its GitHub release by `.github/workflows/publish-github-release.yml`, dispatched by hand from the
tag: `gh workflow run publish-github-release.yml --ref v<version>` (add `-f publish=true` to publish
a draft). It reads the seven installers from their write-once paths on `dl.mirall.app`, checks that
the MSIX is the signed one and that each deb is the right version and architecture, attaches them
as `Mirall-<version>-<os>-<arch>.<ext>` with a `SHA256SUMS` file, and never replaces a file already
attached. When no release exists yet it creates a draft whose notes are the version's
`CHANGELOG.md` entry. Package managers (winget, Homebrew, AUR) and AppImage trackers read these. It
is the only workflow whose token may write the repo, and only that job, in the `release`
environment; `test/invariants/github-release-workflow.test.js` pins it. If the repo turns on
immutable releases, a published release can no longer take files: create it as a draft, run this,
then publish (`publish=true`).

**Asar layout.** `forge.config.js` seals `src/main`, `src/preload` and the built renderer into an
**uncompressed** `app.asar`, and unpacks `src/worker`, `src/shared`, `node_modules`, `resources` and
every `*.{node,bare}`: Bare cannot load from an archive, `bare-sidecar` `chmod`s its binary on first
launch, `dlopen` cannot read an archive, and native tray/notification APIs need real paths.
`src/main/asar-spawn.js` rewrites `app.asar/` → `app.asar.unpacked/` in spawn paths, because
`require.resolve` returns archive paths the OS cannot exec. OTA swaps the whole bundle, so the
layout does not affect it.

**Minimum OS.** It is Electron's: the bundle's `LSMinimumSystemVersion` on macOS (13.0 since
Electron 44). The updater checks no OS version, so an Electron bump that raises it reaches every
install and leaves the ones on the older OS with an app that no longer opens. Such a release
carries a `CHANGELOG.md` entry telling those users to stay on the last version and set Install
updates to Notify me, and a support note in the vault.

**Fuses.** `@electron-forge/plugin-fuses` in `forge.config.js` turns off `RunAsNode`,
`NODE_OPTIONS` and `--inspect` on the packaged binary and turns on `OnlyLoadAppFromAsar` and
embedded asar integrity validation; `scripts/ci/check-fuses.mjs` asserts them on every built binary.
The integrity hash is written into `Info.plist` / the Windows exe resource at package time, covers
only the packed files, and is not checked on Linux. A packaged build also ignores the `MIRALL_*`
levers and `PEAR_DEV_SERVER_URL` (`src/main/env-overrides.js`); automation drives an unpackaged
build.

## Release channels & OTA

Each channel — `dev`, `staging`, `prod` — is a **separate Pear Hyperdrive** with its own upgrade
key. An installed client subscribes to exactly one channel and only moves within it. The target
channel is baked into the bundle at package time: `forge.config.js` writes the channel's upgrade key
into `package.json#upgrade`, which `src/main/main.js` hands to `pear-runtime` at startup.

First install downloads the installer once over HTTPS. After that, `pear-runtime` (embedded in the
Electron main process) follows the channel's drive over Hyperswarm and pulls subsequent updates
peer-to-peer — no app store, no central update server.

## Versioning & tags

Tags must match `v<MAJOR>.<MINOR>.<PATCH>` or `v<MAJOR>.<MINOR>.<PATCH>-<label><N>`:
- prerelease `<label>` is lowercase (`beta`, `rc`, `alpha`, …);
- prerelease `<N>` is `0`–`65535` (constrained by the MSIX revision range);
- e.g. `v1.0.0`, `v1.2.3-rc2`, `v1.0.0-beta10`.

**Version coupling.** The OTA "update available" banner fires only when the staged release's version
is strictly newer than the running app's bundled version, so three values must agree: the **bundle
version** (`package.json#version` at package time), the **MSIX manifest version** (4-part, derived
by `forge.config.js`), and the **staged release version**. A freshly-installed build and its channel
drive therefore carry the same string, so the updater early-returns instead of looping a banner on
every launch. An update whose version is not newer than the running one is never staged;
`test/unit/updater-floor.test.js` pins this.

## Where the rest lives

The operational release pipeline — code signing, channel-drive promotion, and the seed
infrastructure — is documented privately alongside the tooling that runs it. This document covers
only what a contributor needs to understand how the app is built and how updates reach users.
