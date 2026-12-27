# Lessons

Cross-cutting debugging tactics and system gotchas. Read at session start.

**Style for every lesson:** a **bold imperative claim**, then 1–4 sentences with only the mechanism
(why it bites), the tell (the signal that points at it) and the fix (API, formula or sequence). No
dates, incident stories, counts or PR numbers. Merge into an existing lesson rather than adding a
near-duplicate. A rule that belongs to one discipline goes in its doc instead: testing/a11y/scenario
authoring → `testing.md`; visual language → `design.md`; dependency bumps → `dependency-updates.md`;
architecture → `solution-architecture.md`; coding standard → `coding.md`; workflow → `AGENTS.md`.

## Workflow & git

**Plan approval ≠ build approval.** Approving a plan, answering its open questions or refining part
of it is still planning. Start code only on an explicit build signal ("go implement"); when unsure,
ask "start implementing, or keep refining?".

**Base a stacked worktree on the active feature branch, not `main`, when the fix depends on
in-flight work.** Re-verify file/line references in the actual target tree if a subagent explored a
different checkout. Before the first push, `git config --get branch.<feat>.merge` must be empty.

**Session cwd persists across Bash calls — prefix every repo command with `cd <checkout> &&`.** A
one-off `cd` elsewhere silently redirects later relative-path commands, and a wrong-checkout run
succeeds convincingly. Evidence and log paths must contain the `worktrees/` segment.

**Rebase onto `origin/main` immediately before the local run you report.** CI tests the merge: a
test added by a PR that landed after your branch was cut cannot fail locally. The targeted set after
a rebase is "what the incoming commits added", not "what my change touched". Tell: a `test:bare`
file you've never seen dying with exit 134 while your run was green.

**Rebase and `npm install` are one step in a worktree.** A dependency added on main is missing
from an older worktree's `node_modules`. Tell: a test file at 0/0 passed, exit 1 (it died at load).

**A `release/x.y` branch is the last release; baseline design and "current state" claims on
`origin/main`.** Read screens and locale strings with `git show origin/main:<path>` (or a main-based
worktree), and name the baseline commit in the artifact.

**Look before you overwrite.** Run the comparison (`wc`/mtime/`diff`) as its own command and read it
before copying — never chain evidence `&&` overwrite. Plan docs under `~/Projects/Mirall/plans/`
diverge in both directions; reconcile by appending. Recovery: `~/.claude/file-history/<sessionId>/`
plus session transcripts.

**`git checkout -- <path>` restores from the index, not the last edit.** With nothing staged it
discards every unstaged change in the file. To undo a temporary mutation, copy the file aside first
and copy it back.

**Recover an accidental merge into `main` or a `release/*` branch with a revert, never a
force-push.** The `protect-main-release` ruleset blocks non-fast-forward with no bypass. Check
nothing is stranded (`git diff --stat <last-good> <bad-tip>`), tag the bad tip, then
`git revert -m 1 <merge>` and push forward. Releases trigger on `v*` tags, not on a branch push.

**Verify CI by head SHA, never by PR.** After a force-push, `gh pr checks` shows the previous head's
completed run as current, and a head with zero runs has zero pending rows. Require zero
non-completed runs and the expected run count. Every merge to `main` invalidates the verification
of every other open PR.

```
H=$(gh pr view <N> --json headRefOid -q .headRefOid)
gh api repos/<o>/<r>/commits/$H/check-runs \
  --jq '.check_runs[]|"\(.name)=\(.status)/\(.conclusion)"'
```

**Retarget the upper PR of a stack before merging the lower one.** `gh pr merge --delete-branch`
closes any PR based on the deleted branch, unrecoverably. `gh pr edit <upper> --base main` first.

**Verify an issue's claims against the tree before implementing it.** Counts, "still to do" items
and named symbols in a task description are often wrong in both directions; the first pass is
verification, and expect the scope to shrink.

**Quantify what the broken thing was worth before rating a bug's severity.** A dead feature whose
remaining payload is megabytes is not a gigabyte loss; reviewers price the fix off that sentence.

**A user-facing visual change is pushed only after the user has run it locally.** Geometry harnesses
prove alignment, not appearance; green tests are the precondition for asking.

**Run the `test:fe` scenarios that cover a change yourself; ask before the full suite or
`--foreground`.** Background mode keeps the windows behind the user's apps and never takes the
keyboard or pointer, so a targeted run does not interrupt them. `run.mjs` with no scenario id (or with
only flags) runs the whole suite; `--foreground` takes the keyboard and pointer.
Never start a second run while one is going: every run wipes `test/frontend/.work`.

## Tests that pass for the wrong reason

**A test that cannot fail is worse than none — when a red-first test goes green too easily, print
what it observed.** Assert the fixture reached the guarded path (a side effect, a call count) before
asserting the bound; a moved data path filters the old fixture out before the code under test runs.
Delete a guard once and watch its test go red: if it stays green, a later step refuses the same
condition, so drive it through an injected seam that step does not read.

**A "no such frame arrives" assertion is only as good as the waiter behind it.** A helper that
drains every waiter on each incoming frame drops a waiter at the first non-matching frame, so
`t.exception(waitFrame(...))` passes while the frame arrives later. Keep a waiter armed until its
predicate matches, and count the frames the peer actually received.

**A green suite proves the mode it ran in, not the mode you ship.** When a subsystem forks on a mode
(identity vs seed, master secret present or not), check which mode the harness boots before trusting
any test. Destructive paths (leave, purge, reclaim, shutdown) must run in the production mode.

**A test double must model the transaction boundary the test is about.** If the scenario is a window
between staged → in flight → landed, the fake needs that window too (puts land only on `flush()`),
or the red-first proof proves nothing. A fixture round-tripped through a bee loses subclassing —
JSON hands back a plain array.

**A source-scanning guard goes vacuous when you rename what it matches.** Before pushing a rename,
signature change or hoist, grep all of `test/` (integration too) for the old spelling and run every
file that `readFileSync`s a touched source. When a guard slices source by markers, assert
`indexOf >= 0` first — `slice(start, -1)` silently becomes "to end of file". Prefer a positive
property over an absence.

**Pin a value through the production read path, never through the file's text.** A regex over `src/`
fails on a refactor and passes on a regression (a wrong default still matches `\d+`). Source scans
are for structural facts only (an import edge, a statement order).

**Moving an emitter behind a shared module moves a test seam.** Tests that re-wire a module's ipc
(`initX(wrappedIpc)`) stop seeing frames that now leave through the shared reporter. Grep for the
`init*(` seam of every module that lost an emit and re-wire the reporter
(`test/helpers/overlay-ipc.js`).

**Integration tests cannot fake an offline remote owner.** A fabricated ownerKey makes the share
read return null and the pass exit before any gate — the test passes with the gate deleted. Assert
offline-owner behaviour at the flow layer. Likewise a mirror re-fetching its own deleted file is
served from the local overlay spool; "offline owner" needs a mount created after the owner left,
against content this peer never held.

**A two-peer loopback flow never reaches "relayed, then punched through".** The punch lands before
the relay carries a byte. For behaviour that needs a live relayed stream, drive `blind-relay`
directly in an integration test and assert on `relay.stats`; print it once before trusting a red.

**An integration test that stubs a call to throw proves the wiring, never the premise.** Drive at
least one case of a fault class with the real condition (a real `chmod 000` file).

**A layout harness that errors before its assertions is absent, not failing.** Reproduce on a
detached checkout of the base (`git worktree add --detach <tmp> HEAD`, symlink `node_modules`)
before reading the diff. A harness mounting a real dialog needs the app's providers (`ToastProvider`
at minimum) — a missing one renders nothing rather than erroring. `--no-build` reuses stale
`dist/harness-*.js`; `npm run build` does not rebuild them.

**`npm run test:layout:a b c` runs only `a`, and `test:fe s1 s2` only `s1`.** Extra names become
arguments to the first runner. One command per harness.

**A local flow "green" is trustworthy only up to the first throw.** A timed-out `until()` escapes,
brittle records no `not ok`, and the count still looks near-perfect. Compare planned against
executed.

**Piping a test run into `tail` discards its exit code and its `not ok` lines.** Redirect to a file,
check `$?`, grep `^not ok`. Filter gate output case-insensitively (`ERROR:` is uppercase in
`check-test-timing.sh`).

## Testing tactics

**Measure a resource delta from the module's own accounting, never whole-process.**
`brittle-bare -j` is threads in one process: fd and memory deltas measure the neighbours as much as
the subject.

**Run a probe in the worker's Bare through `new Sidecar(entry)`, never by calling its binary.** The
`bare-sidecar` binary is the runtime the worker runs on (an older Bare than `node_modules/.bin/bare`),
but started directly it exits 0 once the entry's synchronous part ends: a pending timer or top-level
`await` never runs, so a broken and a working module print the same nothing. Spawned through the
API, the IPC handle keeps it alive; report results with `Bare.IPC.write()` and end with `Bare.IPC.end()`.

**`launchPeer` on a relaunch sends every handshake twice and doubles the announce backoff.** Its
`profile:set` re-broadcasts on top of `onopen`: a relaunched exchange is `2K + 8` frames and the
first ledger retry is 20 s out. Budget flow timings accordingly.

**A test of platform-conditional behaviour must pin the platform.** CI is Linux, dev is macOS;
`looksLikeNetworkPath` is platform-scoped. Hand the platform in (`fakeWatchEnv({ platform })` with
`NETWORK_CASES` from `test/helpers/with-platform.js`), or use the UNC form when the test is about
something else, and compare assert counts across platforms.

**Never blanket-stub `console.*` in a brittle test.** The runner emits TAP through it. Capture by
the code-under-test's own prefix and forward everything else.

**To simulate a host that died, close the pipe itself, not the Duplex.** `sidecar.end()` is an orderly
close the sidecar forwards to the worker, and `destroy()` also signals the process. A main process
killed hard does neither: the worker only sees its pipe go. `peer.sidecar._ipc.destroy()` is that.

**Adding a required member to an injected `deps` bundle breaks every test double.** If it's an
internal helper (memo, cache, formatter) rather than a substitutable collaborator, call it directly
and assert its effect through a dep already injected.

**A change to what a request admits is a change to every flow test that issues it.** `grep -l` the
flow tier for the request name and check each hit for the state the new rule refuses; re-sequence
the test rather than loosen the rule.

## Static gates and what they miss

**`tsc` does not see `test/frontend-layout/`, so a new required prop breaks harnesses silently.**
Before landing one, typecheck the harnesses once with a throwaway tsconfig that extends the root
and adds `test/frontend-layout/*.tsx`, then grep the output for the prop name; the rest is old noise.

**`npm run build` does not run CI's lint step.** Before pushing, also run
`check-comment-hygiene.sh`, `check-test-timing.sh` and `check-release-mime.sh`.

**Targeted test runs are blind to repo-wide guards.** Adding or moving a file needs the guard family
once (the `.claude/` doc path check, i18n scans, `renderer-contract-only-imports`,
`no-hand-mirrored-vocabularies`).

**A module split is only proven by something that runs it.** `tsc` skips the worker and `no-undef`
resolves a dropped import whose name is a global (`fetch`, `performance`, `URL`) to the environment.
`crypto` is `'off'` in the eslint globals; the rest are not. After moving worker handlers, run one
flow test that exercises them.

**Nothing in CI runs the Electron main process.** After any change to `src/main`, boot it once:
`npx electron . --storage=<tmpdir>`, wait ~15 s, assert it's alive and the log has no
`threw`/`Error`. It catches module-load order: a `const x = require()` below its call site (TDZ),
and a module-scope `require()` of the ESM contract during main's own CJS load
(`ERR_REQUIRE_ESM_RACE_CONDITION` — require lazily inside the function).

**A monkeypatch misses modules that destructure the export at load.** `bare-sidecar` captures
`child_process.spawn` at require time, so the asar spawn patch must be main's first statement
(pinned by `test/unit/asar-spawn.test.js`). Ask "who captures this export at load?" whenever a
refactor moves a require; only a packaged install exercises asar paths.

**In main, load and resolve everything in the app's archive at boot, before the first `getPear()`.**
The updater runs with `process.noAsar` set for as long as a pass takes, and inside that window a
`require.resolve` or a module's first `require` fails with "Cannot find module", at random, in a
packaged build only. The tell is that error for a module that is plainly there. Resolve paths in
`preloadEntrypoints` and name every module loaded inside a function in `BOOT_MODULES`
(`src/main/boot-modules.js`); a test fails for one that is missing.

**Never retype a persisted constant during a move — export it from the new module and import it.** A
retyped key prefix (`'file:'` for `'file/'`) re-addresses every replicated row and passes every
static gate. Mark persisted/on-wire constants at their definition.

**A path codemod must try `.js`, `.ts` and `.tsx` before declaring a specifier broken.** A basename
repair pass will rewire renderer `./ipc.js` (really `ipc.ts`) to the worker's `ipc.js` — the
runtimes share basenames by design. Exclude by full path; run the codemod before `git mv` or follow
it with a repair pass; run `eslint` afterwards (the contract-only import rule catches a crossed
boundary, `tsc` doesn't). Then diff each importer's names against the module's actual exports and
import each repointed module first in a fresh Bare process (the `import-time.test.js` recipe).

**A typed handler is not an exact one.** TypeScript runs no excess-property check on an inferred
return, so `ack-responses.test.js` still earns its place. Widening `tsc` to the worker is opt-in via
`// @ts-check`; fix inferred widening with JSDoc on the callee, never a cast at the call.
Mutation-test a new compile-time guard before trusting it.

**Size a backstop assertion between the two outcomes it distinguishes, not just above today's
value.** A bundle-size guard 200 bytes above the real bundle gates unrelated work.

## Debugging method

**A subagent's reading of library internals is a hypothesis.** Reproduce and instrument before
designing a fix; the decisive signal is often a plain invariant ("is the block on any peer?").
`bare-sidecar` does not propagate env vars into the worker — pass trace switches via the bootstrap
message.

**Read the library's exact throw condition before a targeted fix.** hypercore behaviour depends on
call shape: `STORAGE_EMPTY` fires only for open-by-discovery-key with no key/manifest. A truncated
async stack is not evidence of the high-level caller.

**A flaky-under-load fix is proven only by a repro matching the failure's shape.** One test file at
a time, cores pinned to the CI vCPU count, sustained contention. `MIRALL_TEST_TIMEOUT_SCALE` scales
timeouts, not worker speed. Establish the failing rate first, then require 0/20+ on the same repro.

**"Saw 0 events" with clean logs means the event fired before the listener existed.** Tell: a
one-shot edge awaited right after a relaunch, bimodal pass-fast/fail-to-deadline. Saturate every
core and timestamp both workers' stdout against the harness steps. Fix the harness's memory (the
boot backlog in `launchPeer`), never the deadline.

**A derived cache lags its author's own write.** A gate reading a debounced fold can lose a race
against the very peer the write was about, and an LWW receipt can make it permanent. Apply a local
write to the live entry in the same step as the durable write, and let the fold confirm. Reproduce
by widening `deriveDebounceMs` on the folding peer.

**First attempt passes and the next hangs on the same path → suspect per-attempt state, not
transport.** A persisted record (e.g. `downloads-meta`) left from attempt N. If a shipped fix leaves
CI identical, the diagnosis was wrong.

**Don't paper a convergence gap with a global periodic poll.** It loads every instance, can outlive
shutdown, and masks the cause. Fix the targeted stall; prefer hooking an existing reliable signal.

**A `package-lock.json`-only PR that turns a tier red with zero `not ok` and 100% timeouts is a
transport dependency moving.** Diff the lock by resolved version, not the patch; details in
`dependency-updates.md`.

## Renderer

**A status token names an actor's activity, not a file's condition.** One token for "I am hashing"
and "I am waiting on the owner's hash" makes both sides wear one pill. Tell: a `status → badge` map
that ignores the `isOwn` flag the caller passes. Fix in `contract/statuses.js`, follow the token
through every projection, and assert the derivation in a pure module.

**A new worker→renderer field must be added to the hook's explicit field map.** Hooks project
field-by-field, so a field added only to the type is dropped silently. Trace worker row → IPC → hook
interface → hook `.map()` → shared type → component.

**Gate an empty state on all of its async sources having settled.** A failed read is unknown, not
empty. Give sibling list hooks the same cross-mount cache plus `prune<X>(liveIds)` from `useSpaces`;
never let an event-driven `refresh()` flip `loading` back on. Extract the gate as a pure predicate.

**`useQuery`'s `loading` means "a read is in flight" and re-raises on every refetch.** A boot or
route gate asks "has an answer ever landed" (`data !== undefined || error !== null`), via a pure
projection that never sees `loading` (`model/profile-gate.js`). Gating a tree on it remounts in a
loop that every non-frontend test misses.

**A subscription that writes shared state is installed once, next to the store, never in a hook.**
In a hook it writes once per mounted consumer, defeating the store's identity check.
`installPushBridges` in `store/reconcile.ts`; new writers are justified in the `STORE_WRITERS`
allowlist.

**A screen prop can change without a remount.** `ScreenRouter` renders without a `key`, so switching
spaces reuses the same instance and a `useState` initializer keeps the old entity. Adjust state
during render (`if (prev !== id) { setPrev(id); setValue(read(id)) }`), not in an effect.

**A boot-time config snapshot must be written through.** `config-client.ts` caches `config.json`
once; a setter that persists over its own IPC without mutating the cache reverts on remount. Every
`getXPref` has a `setXPref` that mutates the cache first.

**A focus ring is painted outside the border box, so every clipper eats it.** An `overflow-y-auto`
pane clips both axes. Fix with room — padding cancelled by an equal negative margin — and when
removing `overflow-hidden` from a flex/grid item, add `min-w-0`/`min-h-0`. Pinned by
`test:layout:focusring`.

**A sticky header pins at the scrollport top plus the container's `padding-top`.** Give a pane with
a sticky header no `pt-*`; keep ring room horizontal. Guard in `test/frontend-layout`.

**A `dark:` base and a `hover:` state have equal specificity, so source order decides.** Use a
theme-flipping token (`surface-control`) on anything with interactive states, not a `dark:` variant.

**Re-showing a hidden macOS window focuses the first tabbable element.** A skip-link appears on
restore; guard on a Tab keydown immediately preceding the focus. Reproduce only via a real tray menu
click (`open -a` takes another path).

**`not-sr-only` resets `white-space` to `normal`, so it undoes `truncate` on the same node.** A
label made visible by `sr-only @min-[…]:not-sr-only` wraps word by word in a narrow lane. Keep the
accessible name in one always-`sr-only` node and render the visible variants `aria-hidden` with
plain `hidden`/`inline` breakpoints. Tell: a one-line control growing to four lines only in a real row.

**An empty state answers the user's live question, not the product's best feature.** Lead with the
constraint that contradicts what users bring from elsewhere; keep a differentiator only in its
consequential form.

## Frontend harness (agent-desktop)

**`test/frontend/preflight.mjs` pins the agent-desktop minor floor.** Refs are snapshot-qualified
(`@<snapshot_id>:eN`); `list-windows` includes invisible Electron helpers (filter on `visible`);
`wait --text` matches `name` only while static text lives in `value`; a press with no AX action is
`POLICY_DENIED` (background mode clicks the element's centre through the main channel instead).

**Electron must enable accessibility through `app.setAccessibilitySupportEnabled`, not the
`force-renderer-accessibility` switch.** agent-desktop 0.9 sets `AXManualAccessibility` and reads it
back; Electron reports `false` unless the API turned accessibility on, and every snapshot then fails
with `Renderer accessibility activation was not reflected`. The tell is 0.8 snapshotting the same
window fine.

**Scope every agent-desktop window lookup to `--app Electron`.** The unscoped inventory times out
for as long as Finder's desktop is frontmost (Finder's focused element is not a window), and an
unscoped `snapshot --window-id` resolves through that inventory at ~3× the cost. `screenshot` cannot
be scoped (`--app` is `AMBIGUOUS_TARGET` with several instances), so the harness captures with
`screencapture -l <N>` for a `w-N` window id — the same call agent-desktop makes. A CI runner
always has Finder frontmost.

**A background window takes AX actions but not keys.** `click`/`set-value`/`get` work while another
app is frontmost; `press` needs an AX-focused element the inactive app does not have, and `--app`
cannot tell dev instances apart (all are "Electron"). Keys go through the main-process channel
(`sendInputEvent`, menu accelerators via their menu item). `sendInputEvent` only queues, so wait a
rendered frame before the next step, and give Return/Space their `char` event — a focused button
activates on keypress, not keyDown. `set-value` does not move DOM focus either: a key pressed after
it lands on whatever held focus (a dialog's panel), so `click` the field before typing into it.

**An inactive Electron window still activates the app on macOS 27 unless AppKit's state restorer
is off.** The restorer runs at every launch even with no saved state and, when it finishes after
the window was shown, makes that window key; the window server answers that with an activation,
with no `activate`/`focus` call anywhere in the process. The tell is `did-become-active` firing
~50–90 ms after `showInactive` in only some launches (the ones the restorer loses the race in).
The fix is the launch argument `-ApplePersistenceIgnoreState YES`, which AppKit reads into the
process's argument-domain defaults; a swizzle on `makeKeyWindow` with `callStackSymbols` is
what exposes the caller.

**A click that did not throw is not a click that landed.** agent-desktop 0.9 runs one delivery
and reports `delivered_unverified` when it cannot read the effect, and an AX press on a node React
replaces mid-press (a row re-rendering on every progress tick) does nothing. Confirm by the effect
(the request in the instance log, the state change), and use `pointerClick` for such controls —
pointer events hit whatever sits at that point, as a user's click does.

**A button's content is invisible to macOS accessibility from Electron 45 on; what it shows beyond its
name goes in `aria-describedby`.** Chromium 156 prunes a button's children (native or `role="button"`), so a
status dot, a summary line or a facepile inside one reaches neither VoiceOver nor the harness. The described
text travels as `AXCustomContent`, not `AXDescription`; agent-desktop reports it as `description` only with
custom-content support, and a scenario reads it from the button's `description`, never from child nodes.

**A slow driver hides a test's races.** A step that looks once right after an action passes while every
command costs a process and fails once commands are instant. Wait for what should appear (`shows`),
bound a retry by time rather than by a count of tries, and read a failure at a new speed as a race in
the scenario before suspecting the driver.

**macOS can make a directly launched app frontmost before any of its code runs.** An app started by its
binary asks for the front as it registers; the window server mostly denies it for having no windows, and
sometimes does not. The tell is `SETFRONT` in `log show` for `launchservicesd`, ahead of the app's first
log line. `app.hide()` returns the focus to its owner and `showInactive()` brings the window back without
it; `open -g` avoids the request but loses the Screen Recording grant of the launching terminal.

**A menu trigger is not a `button` in the AX tree.** react-aria's `aria-haspopup` makes it a pop-up
button (`role: "combobox"`). Match menu triggers by name only.

**A `<label for>` shadows the field it labels.** The label gets its own ref carrying the field's
name and precedes it. Read values with `findNode(..., { actionable: true })`.

## Membership & replication

**Gate admission on a fact replicated independently of the candidate.** A joiner's own `member/<S>`
record isn't replicated until after admission, so key the gate off the approval authored by an
existing member. The fold owns the set, not the gate. Include the approver's own approval
(`isApprovedByPeers` skips self).

**Unknown is not "left".** A fold that can't read a member's record must not remove them; let the
leave frame drive removal. On the leave frame, tombstone (`markLeft`) and lift only on genuine
re-entry (`membership:request` → `clearLeft`).

**A guard that a later event lifts does not make an action idempotent.** The fold skips a leaver
while its tombstone stands, but a rejoin request lifts the tombstone while our copy of the leaver's
log still reads the departure, so a fold run before the fresh record arrives would revoke the
approval just given. Identify what was acted on by its own stamp (`departureAlreadyApplied`) and
keep that stamp past the guard, durably. Tell: an approved rejoiner that never enters the roster.

**A gated socket serves a core only when both ends pair it.** `attachPeerCore` on the reader alone
opens a channel the gated remote rejects, so the read times out at `peerReadTimeoutMs` while the
socket stays up. Admission is one-sided (the joiner holds the inviter unverified while the inviter
admits the joiner), so the side that owns the core must hold it on the socket (`holdPeerCore`).
Tell: a remote read that fails after exactly the read budget on a live connection. A second tell:
the session lists an open peer with a `remoteLength` yet its own length stays 0 — the head
request went to a killed peer whose socket has not timed out yet, so retry while the socket lives.

**Closing a lent session does not stop a gated socket serving that core.** The replicator belongs to
the core, not the session, and the core stays open with its channel paired after its last session
closes, so the remote keeps reading appends. A bounded loan ends only by closing the socket
(`closeIfUnadmitted`), as `lendPeerCores` and the membership fold walk do. Tell: a Bare test reads a
block appended after the loan's session closed.

**One notion of "is peer X online" — change every consumer at once.** Display and data-plane gates
read the single liveness truth; the connection registry is for routing only.

**`isOwnerOnline` is false for our own key.** Presence tracks remote peers only, so a gate on
`isOwnerOnline(mount.ownerKey)` freezes every self-mirror. Use the pure predicate in
`mirror-policy.js`.

**When deleting a function, audit its piggybacked side effects.** Grep the body for `emit`/`ipc` and
check each removed `event:*` still fires from a surviving path; polling flow tests won't notice.

## Data layer & hypercore

**A downloader's reported `have` is cumulative and already counts what we served.** Never add it to
the bytes this serve sent: completion is `max(served, have) >= total`, or a download counts as done
at about half way (`serve-ledger.js`).

**Two Corestores on one path conflict inside one process.** The lock is per open file description
and released asynchronously. Open through `openStore()` (`core/store.js`), which retries; never let
boot continue past a failed `ready()`.

**A `get → spread → put` on a bee loses the interleaved writer's field.** Serialize per key
(`createRecordWriter`, `core/bee-writer.js`) and keep `cas` as the assertion.

**Whatever writes through a buffer must read through it too.** A fast path that reads the bee while
writes are staged in a batch sees "not done" and redoes the work.

**A `.catch(() => {})` on a write that encodes status is a future re-drive.** Await it, warn with
key and code, and say in a comment who finishes the intent. `debug` is not surfacing — the default
level is `warn`.

**Open a read-only core by key, then `await core.update({ wait: true })` (bounded) before reading.**
`ready()` doesn't fetch the remote head, so the first read is empty. Assert completeness, not
eventual visibility. A read of blocks already held locally must skip that wait (`sync: false`): with
the only peer holding the head offline, it spends the whole read budget and the read returns null.
Tell: a flaky null at exactly `peerReadTimeoutMs` for data the store has.

**An update answers from whatever is paired, not from the author.** With nothing paired it resolves
at once, and a co-member's empty or stale copy answers in the author's place. When the author is
known to be connected, wait for its own socket to pair the core (`peer.stream === socket`) and read
up to its `remoteLength` (`authorHead`, `peer-bee.js`). Tell: an empty or short capture in
milliseconds from a peer that is online.

**Know who owns a Hyperdrive's corestore before closing it.** `new Hyperdrive(store)` closes `store`
on `drive.close()` — fatal for the root. Delete the authoritative record first so a failed teardown
leaves data, never an unremovable entry.

**A Hyperbee whose Corestore closed underneath it still reports `closed === false`.** Only
`handle.core.closed` is true. Handles are owned by a resource that closes them, never probed by a
cache.

**A cache of live handles needs refcounts for readers too.** Anything holding a handle across an
await must pin it, or an LRU `onEvict` closes it mid-read.

**Never `core.clear()` a Hyperbee's blocks to reclaim deleted rows.** Blocks are data and B-tree
index at once. Reset wholesale with `core.truncate(0)` + `compactRange`, not `clearAndPurgeCore`
(the cached tracker reports the old length and reads hang). Close the bee before clearing. Measure
store size only after `compactRange`.

**Rewrite a local bee in place, never under a new key.** A new key is invisible to every build that
predates it: a rollback, or an installed release sharing the store with a dev build (`npm start`
passes no `--storage`), opens the old key and finds it empty. Copy live entries to a scratch core,
verify, mark, `truncate(0)` the bee and refill it, verify, unmark (`local-bee-rewrite.js`).

**Copy transport chunks before stashing them.** secret-stream decrypts in place in udx receive
slabs. `Buffer.from(data)` at the stash boundary.

**A purged core whose by-name alias survived fails only across a store reopen.** In one process
corestore still serves the deleted core from its cache, so a `get({ name })` + `ready()` passes and
a red-first test goes green for the wrong reason; close and reopen the store before the assertion.
Once it fails, the session whose `ready()` threw leaves a core that `store.close()` trips over
(uncaught `STORAGE_EMPTY`, then a hang), so a purge resolves the alias (`storage.getAlias` +
`hasCore`) and never opens the name blind — `purgeNamedCore` in `core-purge.js`.

**Never delete a core's rows while corestore still holds the core.** Every later `get()` resumes the
cached core, whose bitfield still claims the deleted blocks, so its reads stall until a restart; a
core stays cached while any session, a paired replication channel, or the idle-GC grace keeps it.
Tell: a peer read that hits its full budget after a leave and rejoin in one session. Fix: release
the long-lived holders first, then purge through `store.purge({ discoveryKey })` (a bare key is
taken as a public key), which refuses a core with a live session and closes an idle one —
`purgeCoreDk` in `core-purge.js`.

**A keyPair core's discoveryKey hashes its manifest, not its public key.** Build the
`discoveryKey → name` map on `ready()`.

**On-disk marker strings are an API.** `.mir40-bees-v1` is matched exactly; renaming it re-runs the
migration for every user.

**A factory invoked during a circular import must not read its module's `const`s in its body.**
Tell: `Cannot access 'X' before initialization` naming a constant declared above. Construct nothing
at module level; `boot.js` is the composition root and `test/integration/import-time.test.js`
imports each cycle member first.

**Moving an init into a `Subsystem._open` reorders it, and null-guards that return instead of
throwing fail silently.** Diff its new position against `origin/main` and check every
collaborator it reaches. Restart/crash flow tests are the only layer that catches this. Pass
collaborators as constructor deps, not nullable `hook?.()` slots.

**An `await` on an unref'd timer with no other handle deadlocks under Bare.** The loop empties and
`beforeexit` fires. A wait on the close path must be ref'd.

**Importing `shared/core/paths.js` (or anything `bare-*`) makes a module Bare-only.** Pure string
math lives in `path-keys.js`; the pure modules are listed as `pureSpacesModules` in
`eslint-rules/invariants.mjs`.

**A `bare -e "require('x')"` from the repo root proves nothing.** A transitive devDependency answers
it. Confirm with `npm ls` and probe from outside the repo.

**A parse guard is not a shape guard.** `JSON.parse('null')` succeeds and the next property read
throws into protomux, destroying the socket. After parsing untrusted input, assert
`!!v && typeof v === 'object' && !Array.isArray(v)`.

**A restored own core is read-only until a peer confirms it current.** A writer that appends at a
length a peer already holds signs a second history; hypercore freezes the core on both sides and
pushes the conflict to every peer. Open it with `writable: false` (the key pair is still there for
signing) and keep a live `download({ start: 0, end: -1 })` running until every holder's `remoteLength`
is matched. A session opened by key alone is writable once the auth row holds the key pair, so the
guard belongs on the opener every writer uses. Tell: `[hypercore] conflict detected` on stdout.

**An unprompted write to `settings.json` must not run while the loaded file is broken.** The store
keeps a file it cannot read or parse on disk and runs on defaults until a change the user makes
replaces it; any boot step or bookkeeping write (a seed, a recent list) would instead overwrite it
with defaults and lose every setting. Tell: a "seed when empty" rule — the defaults are empty. Fix:
bookkeeping goes through `updateSettings(mutate, { keepBroken: true })` (memory only while broken),
and the test boots a trailing-comma file and a `chmod 000` file and compares bytes.

**When one setting becomes per-record and can change while work is in flight, re-audit every guard
that reads "where it goes next" for "where it already is".** Mount overlap, leave cleanup, the
partial sweep, the volume probe and the reveal roots each read the current folders; once a pending
row or a claim keeps its own folder, each silently stops covering it. Tell: a list named for the
current setting feeding a guard about things that already exist. Fix: guard against the records
themselves (pending rows' `destDir`, claims' folders), not the setting.

**Cede the worker loop with `setImmediate`, not `setTimeout(0)`, inside a long loop.** A timer's
wait rounds up to the system timer tick, about 16 ms on Windows, so a loop that works in slices of a
few milliseconds spends most of its wall time asleep; an immediate still lets the loop poll I/O and
run due timers. Tell: a walk several times slower on Windows only. A probe that keeps the loop busy
with other I/O hides it, because the loop then never sleeps: measure the cede in an otherwise idle
process. Use `core/loop-budget.js`.

**A catalog read the store holds in memory is one uninterrupted block.** The bee's iterator resolves
without real I/O while its blocks are cached, so a `for await` over it never reaches the event loop
and its hold grows with the catalog until the cache overflows. Tell: a block that scales with the
folder and vanishes above a size. A consumer loop cedes on a loop budget; it never relies on the
`await`.

## Destructive and long-running work

**A "not present" check that prunes its own record makes the state one-way.** Prune only when the
claim is worthless (file deleted, hash changed); a reversible condition (out of scope) reports false
and keeps the row.

**Scope a stored claim against the setting the user promised, not the effective value.** A fallback
reader (`getX() ?? getGlobalX()`) is right for "where does the next write go" and wrong for a scope
check.

**A cross-cutting invariant must be enforced at every entry point that writes either side.** Reject
before any side effect.

**A destructive diff must re-derive its precondition at the moment it acts.** A snapshot taken
before minutes of hashing is stale. Re-resolve the mount, refuse when the root is missing (a
vanished root looks like every file deleted), then re-stat.

**A destructive action's confirmation must be at least as strict as the check that proposed it.**
`statSync` case-folds and follows links where readdir names are byte-exact. Stat first, then confirm
the leaf byte-for-byte in its parent's listing (`disk-presence.js`). The same case-folding makes a
readdir set the wrong substitute for `existsSync`.

**If "in progress" isn't a representable state, work gets done twice.** Give the work an identity
and a state (a queue); keep the old API's contract (resolve after the work, return totals).

**Admission and enqueue are one step.** Enqueue inside the lock, await outside it.

**A cancel that settles a waiter must mark it cancelled.** The consumer checks the marker before
acting, and a cancelled running item stays the path's live item until its executor returns. Anything
that resolves a caller on cancel waits for the tail (`whenPathIdle`) or says the effect is still in
flight; teardown waits for running executors, not just the queue.

**Emit only when state actually changed.** A notifier that fires on a no-op loops with a listener
that answers with the action. Pin the no-op path with an assertion that it emits nothing.

**Stopping a periodic loop must cancel the in-flight pass, not just the timer.** Use a per-key
generation checked between items, abort the active stream, and guard the trailing persist. Assert
both "progress halts" and "state not resurrected".

**A recovery budget that resets on "it booted" doesn't bound a process that exits by choice.** Two
failure modes sharing one exit need two budgets and a distinguishing exit code
(`WORKER_EXIT_UNSTABLE`). Escalation is disarmed until boot completes, and the disarm must not
latch.

**Kill a wedged worker with `worker._process.kill('SIGKILL')`.** The sidecar Duplex has no `kill()`,
and a starved loop can't service SIGTERM. Back it with `process.on('exit')`.

**Two non-atomic writes: order them so a crash leaves the visible failure.** For secret-at-rest plus
a record naming it: config first when adding, vault first when removing, `flush()` rather than
trusting the debounce, and never `catch {}` the delete.

**A level-triggered probe only sees an edge somebody recorded.** Whoever notices a state first
records it where the probe reads (`handleOwnedMountGone`), and the probe reconciles its baseline
against the durable record each tick (`mount.status === MOUNT_POINT_GONE ? false : lastSeen`) while
keeping its early `continue`.

**When a parallel implementation sits behind a mode flag, audit it branch by branch against the
original.** Grep the flag; loose-file and folder shares share the overlay, so a fix on one path is a
gap on the other until the sibling is grepped.

**The worker respawn is the restart primitive.** For a change that can't apply live,
`request('shutdown')` and let `scheduleRespawn` rebuild from the new config — but never behind the
user: store the change, flag it pending, and offer **Reconnect now** with an explanation.

## Network, relay & streams

**Size a per-socket burst allowance by what that socket has proven, not a constant.** A fixed burst
plus a consecutive-drop ban is a cliff at `burst + threshold`. Keep the bucket as decaying debt and
decay the drop counter at the refill rate.

**Attaching replication late strands the cores the remote asked for first.** Protomux rejects a
channel open that nothing is paired for, and the remote does not ask again until that core next
turns downloading; our own later open for that discovery key is what makes its per-core pair answer.
Tell: a core that replicates only after a reconnect or once the remote reopens it. Fix: record the
discovery keys asked for before attaching and open each from our side afterwards, only after the
session's `ready()` (a `replicate` on a session that failed to open destroys the mux) —
`network/replication-gate.js`.

**A measurement that styles the thing it measures needs a tolerance and a rate limit.**
`useHasVerticalOverflow` set its flag from a dependency-less layout effect, and every caller pads its list
by that flag, so any layout that measures differently padded and unpadded flipped it on every synchronous
commit until React hit its nested-update limit (#185, a blank window). It showed only with one real profile
whose list sat on the pixel boundary, and only in the minified production build — fresh-profile scenarios
never overflowed. Fix: overflow means more than 1px, and the flag changes synchronously at most once per
frame (later readings wait for the next frame). A synthetic consumer that fits only when padded
reproduces it deterministically (`test:layout:case -- overflowloop`).

**Never destroy a peer's socket to heal a wedged replication session.** It carries every channel for
that peer. Capture via an explicit bounded `get`, falling back to
`bee.checkout(core.contiguousLength)`.

**Latency injection must preserve FIFO.** Release frames through one queue with
`at = max(now + latency + rand(jitter), prevFrameAt)`, overriding `.write` in place (Protomux reads
`.remotePublicKey` off the Noise stream).

**`rawBytesRead` advances per frame, not per packet.** Liveness signals read `stream.rawStream`
(`bytesReceived` on udx, `bytesRead` on TCP). An idle connection still carries keep-alive frames.

**Decode NDJSON on the newline byte, never `buffer += chunk.toString()`.** A split multi-byte
character decodes to U+FFFD on both halves and `JSON.parse` succeeds. `0x0A` never occurs inside
UTF-8 sequences.

**A bare-pipe server's `close()` waits for every accepted connection, and an accepted pipe is
half-open by default.** A peer that ends its side leaves ours open, so `close` never calls back:
destroy what you accepted first. The same default means a bare-pipe client sees `end` but no `close`
when the server drops it; treat `end` as gone.

**The worker's socket file is stale at almost every launch.** Quit SIGKILLs a worker still tearing
down (main's `process.on('exit')` backstop), and only a clean `close`/`Bare.exit` unlinks the file. The
listener's probe-and-unlink path is the normal path, not a crash path, so it must stay cheap and
silent.

**Bare has no `process`.** Worker code reads the platform from `bare-os` (`os.platform()`), never
`process.platform`; the lint globals admit the name, a Node unit test runs it fine, and the first
flow test dies with `ReferenceError: process is not defined` inside the worker.

**Bare has no `TextEncoder`.** A pure module the worker loads counts UTF-8 bytes by code point
(`socket-path.js`), or takes `b4a`; a Node unit test passing proves nothing about Bare.

**Relay attribution is visible only through `blind-relay`'s `Client.from` + `'pair'` event.**
hyperdht discards it. Relayed is transient (udx `'remote-changed'` upgrades it), so compare
endpoints rather than caching a boolean.

**A relay setting reaches only the next connection.** Apply a change by dropping the sockets; clear
`peerInfo.forceRelaying`, which hyperdht latches and never clears. `off` removes only our
contribution — the peer's relay still applies.

**Freeze the facts that decided a connection's path at pairing time.** Record `via`/`relayMode` per
connection so a mode change can tell old connections from new. Provenance comes from the pairing's
`isInitiator` and an installed relay function, never key equality with the config slot.

**A per-connection array in the status frame needs a scalar digest beside it.** The dedup compares
leaves only.

**Measure a raw udx-native stream between the two hosts before blaming the transfer engine.** A
bare send/receive pair on the locked udx-native, beside `iperf3` on the same path, separates the
transport from the scheduler. The tell for a transport stall: the sender's `rtoCount` ticks while
`retransmits` ≈ `cwnd` (the whole window re-sent after libudx's one-second minimum RTO) and `mtu`
never leaves 1200, while TCP on the same path stays steady.

## Platform & packaging

**A locally packaged macOS build cannot open the installed app's Keychain item.** The ad-hoc
signature is not the one "Mirall Safe Storage" was created under, so `safeStorage` reports
unavailable and the app stops at "Mirall cannot start"; the tell is `Keychain lookup failed …
errSecAuthFailed` in its stderr, on any Electron version. Check startup on a signed dev-channel
build, and never drag a local DMG over the installed app.

**A packaged build ignores `MIRALL_*` and `PEAR_DEV_SERVER_URL`, and refuses `--inspect`.** Env
levers pass only through `src/main/env-overrides.js` (closed when `app.isPackaged`) and the fuses
disable the inspector. Automation that needs the hooks drives an unpackaged build.

**A file the Bare worker reads at runtime must be unpacked from the asar.** Bare has no asar
support, so a `fs.readFileSync` of a path inside `app.asar` fails and whatever the file gated runs
on defaults. The worker finds its package root as `dirname(Bare.argv[1])/../..`, which is
`app.asar.unpacked/` when packaged; add the file's basename to forge's asar `unpack` pattern and
pin it in `forge-hardening.test.js`.

**An MSIX starts only the executables its manifest declares.** Any other `.exe` in the package
folder is refused with 0x80070005 though the ACL grants execute, and a copy outside the package runs;
declare it as an `Application` (hidden with `AppListEntry="none"`) and start it through an
execution alias. Firewall rules from the prompt are keyed to the versioned path, so every update asks
again unless the manifest declares them.

**A console program started by a Task Scheduler task in the signed-in session opens a visible
window.** Windows allocates a console for it, and the task's `Hidden` setting only hides the task in
the scheduler's list. Tell: a `conhost.exe` child and a terminal window titled with the program's
path. Declare the program windowed (subsystem 2 in its header), then hide every console program it
starts itself. A copy made to test this must sit beside its own modules: a program outside an MSIX
cannot load native modules from inside the package.

**A local test DHT answers at once; the public one takes about half a second a request.** A wait
on the network that is free in every test can spend a whole budget in production: the back end's
stop passed all flow tests while skipping every close step on real machines. Tell: a step that
"exceeded the shutdown budget" only outside tests. To see it, run the flow harness once with no
bootstrap on a scratch folder; to pin it in a test, slow the call to what the real network costs.

**A login service keeps running the version it was started from.** Replacing the app's files, by an
update or by hand, restarts nothing, so the new app meets a back end of the old version and reports
"already running". Tell: the service's start time predates the install. Whoever changes the files
restarts the service. On macOS a `launchctl bootstrap` straight after a `bootout` fails with
"5: Input/output error" until the old process is gone: wait for `launchctl print` to fail first.

**Over SSH, Windows reaches neither Credential Manager nor MSIX deployment.** Both fail as access
denied in a network logon; run the step in the signed-in session as a one-off `/IT` scheduled task
that writes its result to a file. Send PowerShell a script file, not `-Command -` on stdin, which
drops a multi-line block not followed by a blank line.

**The AppImage runtime reports a child killed by a signal as exit 0.** An ordinary exit code passes
through, so a launcher that `exec`s the program hides every crash from a service manager's
`Restart=on-failure`. Run it as the launcher's child and `exit $?`, which turns a kill into 128+N.

**Preallocating with `ftruncate` is sparse on APFS/ext4 and real on NTFS.** Preflight with
`statfsSync` and pause on ENOSPC; never retry on a full disk.

**A packaged app's argv is written by the OS.** Split OS-supplied positionals (a `mirall://` link on
Windows/Linux) out before a strict parse, and downgrade any remaining bail to a warning.

**A deep link through a browser or chat can gain a trailing slash.** Strip both ends. The extractor
exists in `main/deeplink.js` and `contract/invite-envelope.js` — fix both.

**Gate a fixed-length encoded credential on string length before decoding.** A z-base-32 final
character can be pure slack, so a checksum can't see a truncation.

**chokidar emits no event for a file unreadable at report time.** A permission fault on read is
found only by a scan.

**A cheap per-row fs check is worth batching only when the syscall count is the cost.** `readdir` is
O(directory) and byte-exact where `existsSync` case-folds; memoize the repeated folder probe
instead.

**A napi-rs package is loaded in Bare by its per-system package name, never by its entry script.**
The entry (`index.js`) reads Node's `process`, `fs` and `child_process` to pick a binary; Bare has
none of them. `await import('@scope/name-<platform>-<arch>[-gnu|-msvc]')` resolves the package whose
`main` is the `.node` file, and the exports sit on `.default`. Tell: `X is not a constructor` on the
namespace object.

**A dependency with one optional package per processor is missing from a cross build.** npm installs
only the build machine's `cpu`/`os` match, the packager copies what is installed, and the bundle
then carries a module of the wrong processor with nothing failing until it is loaded on the target.
Install the target's from the lockfile's address and integrity before packaging (never
`npm install` in a workflow, which re-resolves the tree), and check for it in a packager hook that
throws.

**Probe a Linux keyring on a private bus, and stop what the bus started.** `dbus-run-session` with
its own `HOME`/`XDG_RUNTIME_DIR` keeps a test away from the user's keyring, but a daemon the bus
activates outlives the script and holds an SSH session's output open. Give the bus a config with no
service directories, start `gnome-keyring-daemon --foreground --unlock` yourself, and kill it by
pid. The store's answers differ by code: `PlatformFailure` from the constructor when no Secret
Service answers, `NoStorageAccess` from a read when the collection is locked.

## Security

**Gate member-only operations by capability at the worker boundary.** Name the lesser capability an
op still leaks (e.g. the topic key → join-request spam) and refuse at the data layer if it's
unacceptable.

**Enforce path containment read-side.** A peer can append raw entries that bypass Hyperdrive's
normalization. `startsWith(root)` isn't a boundary; compare a separator-terminated prefix or use
`path.relative`.

**A `profileKey` is a manifest hash, not an ed25519 key.** Rebuild the manifest from `signerKey` +
`signerNs` and check it hashes to the `profileKey`; never answer a `membership:request` naming
someone else's key with the SCK.

**Classify each plaintext field before calling it a leak.** Needed before the gating key exists →
public by design; a pointer to encrypted data → safe; sensitive data not needed pre-membership → the
real bug. Check key granularity before proposing "encrypt the bee".

## Release & build

**Never delete the lockfile to make a cross-platform CI build pass.** A lock regenerated over an
existing `node_modules` can record only the host's optional native bindings; `npm ci` then fails on
the other runners with "Cannot find native binding" (Tailwind oxide, lightningcss). Deleting the lock
"fixes" it by shipping an untested tree; regenerate the lock on npm 11 from a clean tree instead.

**Prerelease channels use single-drive `pear stage` + `pear release`.** Their `upgrade-keys.json`
entry is a string, and versions must increase monotonically (`-beta.<run>`). Only prod uses
`{stage, provision}`. `pear touch` the seed drive on the seed VM first, or staging fails
`SESSION_NOT_WRITABLE`.

**A check in a workflow file does not bind whoever can push the ref.** A tag push or dispatch runs
the workflow from that ref, so `if:` gates, `permissions:` and upload guards in it only stop honest
mistakes. Put the boundary outside the repo: secrets in an environment with a reviewer and a ref
policy, a tag ruleset, and a storage-side lock on what was released.

**`UPGRADE_KEY_PROD` must equal the seed VM's `production.provision` key.** It's baked in at build
time; rotate both together, then release.

**macOS codesign `Sealed Resources=none` / `Signature=adhoc` is a transient flake.** Re-run the job.

**Pin `signtool`'s Windows SDK to the runner image's AppxSip build.** A mismatch signs a package
that fails to install on users' machines.

**A capability gated on "all credentials present" needs an else-branch that fails loudly.** An unset
notarization var shipped signed-but-unnotarized DMGs.

**Date a CI credential break by the secrets' `created_at`/`updated_at`.**
`gh api repos/OWNER/REPO/actions/secrets`; equal timestamps mean added, never rotated.

**Quantify packaging deltas against a CI-equivalent build.** A gitignored subproject `node_modules`
on disk isn't in the artifact.
