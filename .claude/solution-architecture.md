# Mirall — Solution Architecture

> **Scope.** Authoritative for process model, data model, networking, IPC, update mechanics,
> security model. Only what the code cannot tell a reader: cross-process ordering, persisted and
> wire formats, trust boundaries, and the reasons behind decisions. File layout is the tree itself
> (each file's header states its job); UI structure, dependencies, packaging and testing live in
> `design.md`, `dependency-updates.md`, `build-process.md` and `testing.md`. Section numbers are
> stable, so retired sections leave gaps.

## 1. Overview

A serverless P2P file-sharing desktop app: an Electron host that embeds `pear-runtime` for OTA only,
plus a Bare worker holding the entire data layer. Users keep a profile, join **spaces**, and
exchange files directly with peers.

A space has two sharing modes, stored as separate share ids in one per-owner catalog
(`LOOSE_SHARE_ID` for loose files, §3.7), so a file lives in exactly one place:

1. **Loose files** — never synced automatically; peers pick what to download. UI state follows the
   canonical file-state model (§3.5).
2. **Folder shares** — an owner-mounted directory tree, kept in step with disk by a watcher; a peer
   who **mirrors** it gets the files materialized continuously. Both opt-ins are required (§7).

§16 is the identity & security model; §17 the glossary.

### How it ships

- **Dev** — `npm start` (OTA off); `npm run dev` serves the renderer from a watch build via
  `PEAR_DEV_SERVER_URL`. A source `package.json` has no `upgrade` key, so OTA never runs from
  source. A packaged build ignores `PEAR_DEV_SERVER_URL` and the `MIRALL_*` levers.
- **Installers** — `.dmg`, `.msix`, `.deb`, `.AppImage` → `build-process.md`.
- **OTA** — follows a per-channel Pear Hyperdrive (§9). Off on `.deb` installs, which update through
  the package manager.

**Channels.** `dev`, `staging` (shipped publicly as the beta, `-beta.N`), `prod` — each its own
drive and upgrade key, injected by CI (`UPGRADE_KEY_<CHANNEL>`). `prod` builds on a `v*` tag; any
channel via `workflow_dispatch`. The bundle version must equal the drive's `/package.json#version` →
`build-process.md` "Version coupling". Seed-host operations are documented privately.

**Stack.** Versions: `package.json`; pins and their reasons: `dependency-updates.md`. Placement
rules: the file watcher, `chokidar4bare`, runs in the worker (its `imports` map resolves `bare-fs`
there); `bare-*` modules are worker-only; `purgeCoreDk()` uses `hypercore-storage` internals (transitive dep) for raw RocksDB
range deletes, and corestore's core tracker (`store.cores`) to send a core this process holds to
`store.purge` instead, which never deletes a core under a live session.

---

## 2. Process Architecture

**Main** owns lifecycle, window, OS integration and the OTA updater. The **renderer** is sandboxed
and reaches main only through `window.bridge`. The **worker** (Bare child process) owns all P2P,
storage and transfer logic, and the file watchers that keep shared folders and loose files in step
with disk. The worker listens on a local socket that admits only the owning user; main opens one
connection to it per window and moves that window's bytes unparsed, so each window is a client of
its own. The spawn pipe is main's: it carries the hello, the bootstrap and shutdown down, and the
worker's main-request frames up. No secret rides it: once the worker has announced its socket, main
connects to it as a client of its own and hands over the identity key (`identity:unlock`).

```
┌─────────────────────────────┐ window.bridge ┌───────────────────────────┐
│ MAIN  src/main/             │ ◄───────────► │ RENDERER  src/renderer/   │
│  pear-runtime: OTA only,    │               │  app:// origin, sandboxed │
│   own corestore + swarm     │               └───────────────────────────┘
│  worker host · config.json  │                            ▲ pear:worker:ipc/
│                             │                            │ stdout/exit (ipc: one
│                             │                            │ socket connection per window)
└─────────────────────────────┘                            │
   │ hello, bootstrap,    ▲ main-request frames            │
   ▼ shutdown             │ (roots, socket path)           │
┌───────────────────────────────────────────┐              │
│ WORKER  src/worker/main.js + boot.js      │ ─────────────┘
│  Corestore: profile bee, encrypted local  │
│   bees, share catalogs, intents           │
│  Swarm (mirall/handshake) + ContentSwarm  │
│  overlay content backend · file watchers  │
└───────────────────────────────────────────┘
                  ▼  replication + handshake / content channels → PEERS
```

**A back end without the window.** The worker can also be started on its own, from a source
checkout or from an installed app's bundle (the login service, below):
`bare src/worker/main.js [--storage <dir>] [--verbose] [--service] [--dev …]`. It is headless when
nothing spawned it — `Bare.IPC` is null (the plain `bare` binary) or it has a command line (a host
spawns it with none; the sidecar build of bare that the desktop app ships opens fd 3 regardless, and
`src/worker/headless-entry.js` releases that pipe). The command line stands in for the bootstrap
frame (`src/worker/headless-args.js`, same keys, same `assembleRuntimeConfig`); `--dev` admits the
test levers (`--dht-bootstrap`, `--feature-flags`, `--runtime-config`, `--key-store`), which nothing else accepts.
No key is on it, so after the listener is up the worker **waits for its key**, as every worker whose
bootstrap carries none does, spawned or not: the router goes live with the recovery set (process,
identity, restore) plus `identity:unlock`, `identity:status` reports
`{ locked: true, code: 'IDENTITY_AWAITING_KEY' }`, and the recovery actions refuse, since nothing has
been tried. A host client sends `identity:unlock { kek, relaySeed? }` — the KEK the desktop app keeps
in the OS keychain, so the provider is still `os-keychain`; the socket is a different transport for
the same key — and the worker opens the identity in place (`src/worker/key-wait.js`): it puts any
pending identity change in place, runs the same `boot()`, registers every handler, greets every
attached client again with `event:worker-ready`, and only then answers. A key that cannot open the
identity is refused with its lock code and the worker **locks**: `identity:status` reports that code,
the key is held, and the locked identity's recoveries are served (below); another `identity:unlock`
replaces the held key. Attempts and recoveries are serialized, and once the identity is open every
further unlock is refused. A headless worker with a key store does not only wait: it reads the key
from the store and hands it to the same wait (*The key in the system store*, under "Identity at
rest"). A key on the spawn frame is dropped unread (see "Worker spawn"). A headless worker is stopped by a `shutdown` request or by SIGTERM/SIGINT
(Ctrl+C/Ctrl+Break on Windows), each running `safeShutdown` with exit 0; no client's departure
stops it. It prints the `socket:listening` frame a host would have been sent as one JSON line on
stdout, and its log lines open with an ISO time unless `JOURNAL_STREAM` says a journal stamps them.
Every back end, spawned or not, also keeps what it writes to its console in `backend.log` beside the
store (`src/shared/core/log-file.js`): owner-only, rotated at 4 MiB to one `backend.log.1`, and
never inside `app-storage/`, which hypercore-storage sweeps while it has no `CORESTORE`. A back end
the app attached to sends nothing to the app's log ring, so for one the diagnostics bundle adds the
redacted tail of that file (`src/main/backend-log.js`). `--service` marks a start by the login
service: there "another back end holds the data folder" exits 0, not 73, so the service manager
stops without a wrapper script translating the code.
Verbosity: `--verbose`, then `MIRALL_VERBOSE=1`, then the stored choice. A spawned worker that is
waiting or locked is not booted: its host's pipe closing still stops it as orphaned, a `shutdown`
request stops it with exit 0, and the crash backstop stays disarmed.

**Service prototype (not shipped).** `scripts/service-prototype/` installs the back end as a
per-user service for a source checkout: a launchd agent, a systemd user unit, or a scheduled task at
logon that is not elevated. Per-user because the back end opens that person's data folder and the
app uses a back end only when its socket or pipe belongs to exactly that user; a Windows service or
a system-wide daemon runs under another account. It is restarted only after a crash: exit 0 and
exit 73 (another back end holds the data folder; 0 under `--service`) end it until the next login, or a back end the app
started first would make the service start again and again. launchd's `ProcessType` `Background` is
left out on purpose: it throttles the process so far that a stop can arrive before the back end has
opened its socket. The README there lists what each system still has to show.

**The login service.** An installed app can run its back end as a per-user login service, so it
starts at login without the window and comes back after a crash: a launchd agent, a systemd user
unit, a Task Scheduler task (`src/main/backend-service.js`, `src/main/service-control.js`; the
definitions in `src/shared/core/service-definitions.js`, shared with the source-checkout prototype in
`scripts/service-prototype/`, which uses other names so both can sit on one machine). It runs this
build's own `bare` and worker entry, with the app's data folder named and `--service`, under which
"already running" exits 0: each system restarts only after a crash, so a stop that was asked for
stays stopped. On Windows the task also starts every minute and skips while the back end runs,
because the Task Scheduler's restart on failure never restarted a killed back end in the prototype
runs; stopping it there disables the task first. An AppImage's files sit in a mount that moves with
every start, so its service runs the AppImage itself with `--backend-service`, which
`resources/linux/AppRun` turns into the bundled back end. The mount's process belongs to the unit,
so the unit mounts at a path of its own (never the app's mount, which ends with the app), sends a
stop to the AppImage runtime alone, which hands it to AppRun, which waits for the back end's
shutdown, and unmounts what the runtime leaves after every stop: a stop sent to every process at
once ended the mount under the shutdown, which then crashed. Windows refuses to start a program inside
an MSIX's folder that the manifest does not name, so `resources/win32/AppxManifest.xml` declares
`bare.exe` as a hidden second application with the alias `mirall-backend.exe`, and the task runs that
alias from `%LOCALAPPDATA%\Microsoft\WindowsApps`. `bare.exe` is published as a console program, and
Windows gives a console program a console: a window on the desktop for as long as the back end runs,
since the task starts it in the signed-in session, which is the only place the system store can be
read. The task's `Hidden` setting hides the task in the scheduler's list, not the program's window,
and a hiding wrapper is what the scheduler would end in place of the back end. So packaging declares
the bundled copy a windowed program (`windowBackEnd` in `forge.config.js`; the build checks the
artifact): it gets no console whoever starts it, and its pipes and message channel to the app work
as before. Started by hand from a terminal it therefore prints nothing unless its output is
redirected; `backend.log` is unaffected, and so is a source checkout. The back end must hide every
program it starts itself (`windowsHide`), or that program's console is a window of its own.
On macOS and Linux the published file is called `bare`, which is all Activity Monitor and `ps` show.
Packaging renames the bundled copy ("Mirall Back End" on macOS, `mirall-backend` on Linux; the names
live in `src/shared/core/back-end-program.js`) and points bare-sidecar's own `#bare` map at it
(`nameBackEnd` in `forge.config.js`; the build checks the artifact), so the app's own back end and
the login service both run under that name. It is a rename and not a link or a second copy: a
symbolic link leaves the process named `bare`, a hard link does not survive a copy to another disk,
and a copy adds the program's size again. Windows keeps `bare.exe`, which its manifest names. A
source checkout keeps the published name, so the lookup tries the packaged name first. The manifest also declares both programs'
firewall rules (incoming, private networks only): rules the firewall prompt creates are keyed to the
versioned path, so every update would ask again, and a back end started at login would ask with no
window to explain it. An MSIX's folder carries its version, so every start of a packaged app compares the installed definition with the one it would write and
rewrites it when they differ. A running service keeps the version it was started from, whatever is
installed since, and the app uses only a back end of its own version, so the two are kept in step in
two places (`createLoginService`, `applyUpdateWithService` in `src/main/backend-service.js`). At
quit, an update the app applies happens between the service's stop and its start, and one already
put in place during the run (Windows, Linux) restarts it. At start, an app that finds a back end of
another version on its profile restarts the service once and uses the back end that comes up: this
covers a build installed by hand, where no quit of the app applied anything. A back end of another
version that is still there afterwards is not the service's (a second copy of Mirall), and the
already-running screen stands. On Linux an update replaces the AppImage while the app runs, so a
service restarted meanwhile runs the new version and restarting it again changes nothing: the app
restarts itself into that version (`relaunchInto`, `src/main/updater.js`). Every such stop first asks the back end to shut down over its socket
(`stopServing`, `src/main/backend-discovery.js`), because ending a task on Windows ends the process
with no shutdown; the system's own stop follows as the backstop. A source checkout never restarts an
installed app's service. The service applying updates itself comes later.

The service is turned on and off by the switch in Settings → General (`service:status`,
`service:set`; `createServiceSwitch` in `src/main/backend-service.js`). It is on exactly when its
definition is installed: that is read from the system each time and stored nowhere, so a service
removed with the system's own tools is off in the app too, and a start of the app never turns one on
or off, it only rewrites an installed definition that no longer matches the build. One back end holds
a profile, so the switch is a hand-over whose order is fixed in `src/main/worker-host.js`. Turning it
on (`handToService`) stops the app's own back end, installs and starts the service, and attaches to
its back end, which hands it the key that it then stores for a start with no app; a service whose
back end does not come up is removed again and the app's own back end returns
(`SERVICE_NOT_STARTED`). Turning it off (`takeFromService`) asks the service's back end to remove
the stored key (`identity:forget-key`) while it still runs, because only that back end reads and
writes the item. The request names the app's own key. When `kek.enc` could not be read the app
minted another, and the stored key is the only one that opens the identity: the back end then seals
the identity under the app's key before it removes the stored one. While no host has shown a key it
keeps the stored one, which is why `mirall service off` can leave it. The app then stops the back
end cleanly, removes the service and starts its own. A window that
starts during a hand-over waits for it: a spawn in the gap would take the profile from the service.
The renderer runs the switch as a deliberate restart (`switchService` in `src/renderer/ipc/ipc.ts`),
so it spends no respawn budget. When the service is installed and the app runs a back end of its
own (the service's was lost and the app spawned one, or a restarted service did not come back),
that back end is asked instead: it keeps no key, never reads or writes the item, and opens the
system store for this one removal (`removalStore` in `src/worker/ipc/identity-unlock.js`), so the
key never outlives the service. A checkout opens no store. The cost is that a locked Linux keyring
can prompt here, for someone who had turned the service on and is turning it off. A source checkout has no installed back end for a
service to run, and shows the switch disabled.

**Stop Sharing and Quit.** With the service on, quitting the app leaves sharing running, so stopping
it is a command of its own in the tray and the app menu, directly above Quit and shown only while
the service is on (`buildTrayTemplate`, `buildAppMenuTemplate` in `src/main/menu.js`). It is the one
app menu item in the app's language, taken from the tray's labels, because the fault screen's advice
names it and must name what the menu shows. It *holds* the service
(`holdService`, `src/main/service-control.js`): the system is told not to start it, at sign-in
either, and on Windows not on the minute, while the definition and the stored key stay, so the
switch still reads on (S-30). Disabling is the system's own switch on each (`launchctl disable`,
`systemctl --user disable`, the task disabled), and it comes first: only then is the back end asked
to shut down and the service stopped, so nothing starts the back end again while it shuts down. After a hold nothing in that run stops or starts the service, so the quit's
update step cannot bring it back. Opening the app ends the hold: with the service installed and no
back end running, the app resumes the service and waits for its back end instead of spawning
(`fromService`, `src/main/worker-host.js`), because a spawn would take the profile and the service,
starting a moment later, would find it taken and end. Only when that back end does not come up does
the app serve the profile itself. A resume rewrites a stale definition before it starts the service
(`createLoginService`, `src/main/backend-service.js`): on Windows the definition names the installed
version's folder, so after an update the old one starts nothing. Any start of the app ends the hold,
the one "open at login" makes included: a running app needs a back end and any back end shares, so
keeping the hold would mean skipping a start the person asked for; the switch is what keeps sharing
off across logins. launchd keeps a held service's entry beyond its definition's removal and refuses
to load it, so an install enables it first. Known limitation: on Windows an install or update with
the service on takes about half a minute longer, because the back end has neither a window nor a
console and so cannot be asked to close; the installer ends it after its wait, which the store
survives. Deferring updates while the package is in use is not the remedy: it would hold every
update back for as long as the service runs. The fault screen's advice follows
the same fact (`src/renderer/model/worker-fault-copy.js`): with the service on it names this
command, since "quit and open again" would leave the back end running.

**Default data folder.** Started without `--storage`, a headless worker opens the folder the desktop
app uses: Electron's `userData` is `<appData>/<productName>` — `productName` is "Mirall", not the npm
name `mirall`, which on Linux would be another folder — and the store is `app-storage` inside it
(`src/shared/core/default-data-dir.js`). `--storage <dir>` names that data folder, as the desktop
app's `--storage` does.

| OS | `<appData>` |
|---|---|
| macOS | `~/Library/Application Support` |
| Linux | `$XDG_CONFIG_HOME`, else `~/.config` |
| Windows | `%APPDATA%`, else `<home>\AppData\Roaming` |

An MSIX-packaged install has its AppData redirected by Windows; that path is not this one.

### Main process (`src/main/`)

`src/main/main.js` only wires modules. Invariants:

- **Asar shim first.** `src/main/asar-spawn.js` is main's first statement: `bare-sidecar` captures
  `spawn` at load, and without the `app.asar/` → `app.asar.unpacked/` rewrite the packaged worker
  spawn fails with ENOTDIR.
- **Argv never aborts boot.** `src/main/boot-argv.js` strips deep links (Win/Linux pass them as
  positionals) and turns any parse bail into a warning. Flags: `--storage <dir>` (also redirects
  `userData`, so instances never share a `config.json`), `--no-updates`, `--hidden`.
- **Updater.** `src/main/updater.js` builds `PearRuntime` lazily, with its own Corestore under
  `<dataDir>/pear-runtime/` (never the worker's store); without an upgrade key the updater is
  `null`. Windows/Linux apply a staged update as soon as it arrives. macOS waits for quit, because
  swapping mid-session lets disk reads mix new files with old in-memory code.
  `src/main/apply-error.js` reports a failed apply only while it names the running version, and
  never deletes the record on read.
- **Worker spawn.** `src/main/worker-host.js` spawns only allowlisted specifiers
  (`src/shared/contract/workers.js`), then writes `hello` (IPC protocol version) and `bootstrap`.
  The bootstrap carries what only the host knows — storage, version, upgrade key, the OS downloads
  folder, the `MIRALL_*` test levers — and no secret. No preference and no feature flag rides it
  either (`test/invariants/bootstrap-allowlist.test.js`): the worker owns both (see "Settings"
  below). A failed write of either frame destroys the worker and fails the spawn, because the
  worker never asks for its bootstrap again.
  The KEK comes from `safeStorage` (`src/main/identity-kek.js`); without secure storage main
  refuses to start rather than write an unprotected identity. The worker starts waiting for its
  key. Once it has announced its socket, main (`src/main/worker-request.js`) connects to it as a
  client of its own — the same private-directory check as a window, a `hello` as
  `electron-main`, `keepalive` answered — and sends `identity:unlock { kek, relaySeed }`, the
  seed being the relay seed that KEK unseals, both read when the worker was spawned. This covers
  every path through `getWorker`: first start, renderer-driven respawn and `restartWorker`. The
  reply has no deadline, because it comes after the whole boot, migrations included.
  A window is told the worker started (`pear:startWorker` resolves) only after that request has
  settled, so it never sees a worker that still waits: no flash of the locked screen, and the
  renderer's readiness and respawn budget keep meaning "the worker is serving". A lock code
  (`IDENTITY_LOCK_CODES`) is a settled start: the window connects and shows the locked screen. Any
  other failure — no key to give, a refused connection, a dropped one, another error code — is a
  failed spawn, handled as a lost bootstrap is: the worker is destroyed, not cached, and the
  start rejects, so the next start spawns afresh.
  The key travels over the socket rather than the pipe so that the pipe carries nothing a process
  that reads it could use to open the identity, and so that a desktop-spawned worker and a
  headless one are unlocked by the same request. It is the only way: main cannot put the key on the
  bootstrap, and the worker deletes `identityKEK` and `relaySeed` from a frame that carries them
  before anything reads it (`bootstrap-allowlist.test.js`), so a back end started by anything else
  is never opened by what its starter wrote to the pipe.
- **Window connections.** `src/main/window-connections.js`. `pear:startWorker` uses a running back
  end or spawns the worker (below), waits for its `socket:listening` main-request (main never
  derives the path) and for the key to be handed over (above), checks that
  the socket's directory is private to this user (Unix), and opens the calling window's own
  connection; a reload replaces it. `pear:worker:writeIPC` answers `false` for a window with no
  connection, so the renderer fails that request at once. A window hears exactly one
  `pear:worker:exit` per worker it started: the process's exit code, or `0` when its socket closed
  while the process lived (after a 1 s grace in which the exit code may still arrive). A
  spawned worker's pipe needs no client-side owner check on Windows: its own child bound it as the
  first instance under an owner-only DACL.
- **A running back end is used, not duplicated.** `src/main/backend-discovery.js`, called from
  `worker-host.js` before a spawn. Main reads `<dataDir>/run/daemon.json` synchronously; with no
  record (every normal start) it spawns in the same turn. A record is advisory and is trusted only
  when the back end it names passes four checks, in order: owner (POSIX: the run folder and the
  socket's folder private to this user, the socket a socket this user owns; Windows: the pipe's
  owner is this user, below); a hello-ack; a `dataDir` in that ack equal
  to main's own resolved data folder (the back end states the folder whose lock it holds, resolved
  with `realpath` after taking the lock, to host clients only; a record copied or moved with its
  folder names another profile's back end, which is never handed this profile's key); and an
  `appVersion` equal to the text a spawn of this build would state (`versionLabel`,
  `src/shared/contract/release-channel.js`; beta number included) with a `channel` equal to this
  build's (`deriveChannel`: a back end started from a source checkout is a development build, which
  takes test levers and the staging signing key, so an installed app never uses one). A socket that refuses or is gone
  is stale within a 1 s connect bound, and main spawns as without a record, as it does for an owner
  or folder that does not match. A socket that accepted but has not answered within 60 s is a busy
  holder (a boot can hold its loop that long, `ipc-liveness.js`): it is neither used nor stopped,
  and the window gets exit 73, the already-running screen. So does a back end of another version,
  unless it is the login service's, which main restarts (§ "The login service"). A spawn that
  exits 73 is followed by three more looks for the holder over 1.75 s (it took the lock between
  the look and the spawn) before the 73 stands.
  **The Windows owner check.** Main runs on Node and cannot read a pipe's owner, so
  `src/main/pipe-owner.js` starts a short-lived process on the back end's runtime
  (`src/worker/pipe-owner-probe.js`, resolved at boot beside the workers and on no list a window
  can name). It connects with bare-pipe and compares two readings of `remoteCredentials()`: the
  pipe's owner as its client end reports it, and this process's own user, read on the server end
  of a pipe it connects to itself (`src/worker/pipe-owner-read.js`). It answers one line, `owned`
  or `refused`; an exit, any other answer, or none within 5 s is a refusal. The owner must be
  exactly this user. A pipe is owned by its creator's default owner, which for an elevated
  process is normally the Administrators group: that names no one, so such a back end is never
  used, by an elevated app either, and the window gets the already-running screen. This holds on
  GitHub's Windows runners too, measured there: a test that starts a back end and a client of it
  first makes its processes own what they create as the user (`scripts/ci/own-as-user.ps1`). Where
  an elevated process's default owner is the user (some managed machines), its pipes are this
  user's and are used. The probe judges a name, and a name can pass to another
  user's pipe once its server holds no handle on it. Two facts decide what guards that, both
  measured on Windows and kept as tests (`test/unit/pipe-name-anchor.test.js`): a client's open
  connection does **not** keep a pipe's name, and the server's end of one connection does. So
  main opens a connection of its own before the probe runs, says nothing on it, and after
  `owned` asks `identity:status` on it under a random id. A reply under that id means the
  server's end was open after the check, so the name was that pipe's throughout: the pipe judged
  is the pipe main is on. Main keeps this connection for as long as it uses the back end, and
  asks the same question again once every later connection stands and before anything is written
  on it: the greeting, the status, the key, `folders:reveal-roots`, each window's connection. An
  unanswered question fails that connection. Do not replace this with a held client connection,
  or drop the question for a connection that "was just verified": neither proves anything. The
  probe runs only when a run record exists, so a normal start pays nothing.
  An attached back end sits in `workers` as `{ attached: true, socketPath }`. Main sends it
  `identity:status` and, only when it waits for a key or is locked, `identity:unlock` with the key and
  relay seed, never during a quit; an unlock refused because another client's key opened it
  meanwhile is success. It is never sent a bootstrap, so it keeps its own download folder, dev mode
  and levers. Main reads none of its output and never ends it: quit and the pre-update stop only
  close its window connections, and `process.on('exit')` signals only spawned children. A restart
  (`pear:restartWorker`) depends on whose it is. With this build's login service installed it is
  the service's: main lets go of it, restarts the service (`restartServed`), tells the windows it
  ended and attaches to the new one, or spawns its own when none comes up, so Free up, Start fresh,
  a restore and a relay identity change work with the service on. Any attached back end counts as
  the service's then: telling a hand-started one apart would need a query to each system's service
  manager, and the restart ends with the service's back end either way. With no service installed
  the restart resolves `{ ok: false, code: WORKER_STARTED_ELSEWHERE }` and the back end is left as
  it is: an action that ends in a restart asks `pear:workerRestartable` (`assertRestartable` in
  `src/renderer/ipc/ipc.ts`) before its first step that cannot be undone, and shows that code's
  sentence instead of starting, and a relay identity change is saved and applies when the owner
  restarts the back end, which reads the stored relay seed itself. Reveal roots are asked of it (`folders:reveal-roots`)
  when a reveal outside home is authorized, since only a spawning host is pushed them.
  Main trusts a cached attached back end only while some window holds an open connection to it
  (one to a back end that ended closes); a start with none looks for it afresh and opens it again,
  and a failed window connect forgets it. A window connection to it that closes makes main forget
  it; the window hears exit 0, and its respawn first looks for the back end's return for 8 s
  (stopping takes up to 4 s before the lock is free, then the owner starts it again) before main
  spawns its own and takes the lock.
- **Environment levers.** Main reads `PEAR_DEV_SERVER_URL` and the `MIRALL_*` test and debug
  hooks only through `src/main/env-overrides.js`, which returns nothing on a packaged build. The
  two release rollback levers and the AppImage runtime's variables are the listed exceptions
  (`test/invariants/main-env-reads.test.js`).
- **Window.** It loads `app://-/index.html`, a privileged scheme, so origin and CSP `'self'` survive
  a reload, with `sandbox` and `contextIsolation` on. The page itself draws the start screen, beside
  `#root` and shown while that is empty, so nothing waits for the bundle and no start is held up to
  show it. Chromium remembers the zoom per profile, so the first paint already has the saved one;
  `did-finish-load` sets it again from `config.json`, which is the source of truth.
- **Config.** `config.json` holds the host's preferences only — window, appearance, general,
  notifications, `ui`. `src/main/config-store.js` is its only writer (debounced atomic writes,
  merge-over-defaults). The renderer reads a sync snapshot and adopts the sanitized snapshot main
  returns from each patch.
- **Theme.** The choice is two values in `config.json`, per device: `appearance.theme` (the mode)
  and `appearance.family`. The families, and which are offered today, are data in
  `contract/themes.js`, read by main and renderer alike. Main resolves the stored family to the one
  in effect — in the renderer snapshot, so the first paint (`assets/theme-bootstrap.js`) needs no
  rule of its own, and for the native window background, which must match the page before it loads.
  A seasonal family carries its last day in that data, so it gives way to the family it stands in
  for on a date, **without a release**: the app already holds both. Whoever had the seasonal family
  picked falls back to the default family rather than to its replacement, which they never chose;
  the stored value is left alone. The renderer resolves again when the window regains focus, so the
  date can pass while the app is open.
- **Settings.** `settings.json`, beside `config.json`, holds what the data layer acts on — the
  download folder new spaces start in, this device's recent download folders (`downloads.recent`,
  as many as the `recentDownloadFolders` runtime-config row allows), the bandwidth caps, the relay
  slot, `downloadConcurrency` (file-only, no UI) and the backup folder and repository id. The worker is its only writer
  (`src/shared/core/settings-store.js`, write-through, atomic); main never reads it. The file is read
  once at start, so it is never edited while the worker runs: the edit would be overwritten by the
  next change, and re-reading the file on change would lose whichever of the two came first. A
  setting changes through its own request, never a whole-settings write, so two clients cannot
  overwrite each other. The two settings with no request, `downloadConcurrency` and `links.baseUrl`,
  are operator levers, edited in the file while the worker is stopped. A
  `settings.json` that exists but cannot be read is kept, and the worker runs on defaults until a
  change the user makes replaces it; the recent folders are this device's bookkeeping, held in
  memory only while the file is broken. The recent list's configured length applies from boot's
  hydrate, which runs after the runtime config is set. The first
  worker boot without it imports the moved groups from `config.json`, and main drops them from
  `config.json` on a later load once `settings.json` exists (`contract/settings-file.js`). Feature
  flags are read by the worker from `feature-flags.json` at its package root (unpacked beside it
  in a packaged build); `MIRALL_FEATURE_FLAGS` reaches it as the bootstrap's `featureFlags`
  override. Precedence: bootstrap > `settings.json` > `feature-flags.json` > schema default
  (`src/shared/core/runtime-config-sources.js`).
- **Quit order** (`src/main/lifecycle.js`, one run per process): mark quitting → flush config →
  stop workers (shutdown frame, SIGTERM 3 s, SIGKILL 5 s) → apply update, the only step that may
  defer the quit. A failing step never skips later ones.
- **Deep links.** `open-url`, `second-instance` and cold-start argv all go through
  `dispatchDeepLink`. `src/main/deeplink.js` accepts only a `mirall://join/<code>` whose invite
  decodes. Links queue until the renderer calls `deeplink:flush`. Linux desktop-entry handling:
  `src/main/xdg-integration.js`, §5.2.
- **Reveal allowlist** — the only app state main holds. `shell:showInFolder` accepts home and the
  roots the worker pushes (`reveal:roots`): every folder that holds a download or a partial (each
  space's folder, the folder for new spaces, the recent folders, and every folder a pending row or
  a claim names) and every owned or mirrored mount path, republished when one of them is added.
  The pushed roots are dropped when that worker exits. A back end main attached to rather than
  spawned is never pushed to; main asks it for the same set (`folders:reveal-roots`) at each
  reveal, and one that does not answer within 5 s adds no root.

### Renderer (`src/renderer/` → `assets/dist/`)

`src/renderer/ipc/ipc.ts` is the worker channel. Requests are `{ id, type, …args }` and answers
`{ id, data }` or `{ id, error, code }`. Any other `type` is an event for `subscribe()`, and cancel
is a control frame. The worker starts on the first request, and `src/renderer/ipc/worker-respawn.js`
owns respawns. After a respawn, the `event:worker-ready` epoch tells the renderer to resync its
query store in place.

`src/renderer/ScreenRouter.tsx` ends on a `never` binding, so every screen in
`src/renderer/shell/navigation.ts` must be routed. An action aimed at a screen that is not mounted
yet travels as `pendingSpaceAction` state, never as a window event, which cannot be retried and is
lost on a slow mount. The update banner is passive (§9).

### Worker (`src/worker/main.js` entry + `src/worker/boot.js` root)

The **entry** owns the crash backstop, the pipe and its close hooks, bootstrap, membership control,
handler registration (handlers in `src/worker/ipc/`), the shutdown deadline and `Bare.exit`. The
**composition root** builds subsystems with their collaborators, starts them in a declared order,
and returns `close()`, which reverses it. Neither `boot()` nor `close()` exits the process, which
makes in-process restart testable.

Bootstrap:

1. `createIPC(Bare.IPC)`.
2. `installCrashBackstop` **before the first `await`** (it escalates only once boot completes).
3. `await ipc.bootstrapPromise`. An unsupported protocol version exits with
   `WORKER_EXIT_PROTOCOL_MISMATCH`, which the renderer does not respawn. Then the feature flags
   and `settings.json` are read and the runtime config assembled from the three
   (`assembleRuntimeConfig`).
   Then the listener (`src/worker/listener.js`), before anything touches the store: the profile
   lock `<dataDir>/run/daemon.lock` (fd-lock), then `listen({ ownerOnly: true })` on
   `<dataDir>/run/daemon.sock` (a temp-root fallback past `sun_path`, `\\.\pipe\mirall-<hash>` on
   Windows; `src/shared/core/socket-path.js`). `run/` sits beside the store, never in it: an
   identity set-aside moves every entry of the store directory. A socket file nobody answers on is
   unlinked and bound once more. A held lock or a live listener exits `WORKER_EXIT_ALREADY_RUNNING`
   (73, terminal: the renderer shows that Mirall is already running); any other failure exits
   `WORKER_EXIT_LISTEN_FAILED` (74, retried). Admission is bare-pipe's `ownerOnly` plus
   `src/shared/core/peer-admission.js`, and an admitted connection attaches as `TRUST.HOST`: it is
   the owning user. The path goes to main as the `socket:listening` main-request.
   Once bound, the worker writes `<dataDir>/run/daemon.json` (`src/shared/contract/run-record.js`:
   `{ v, socket, pid, version }`, atomic, 0600, always beside the lock even when the socket sits in
   the temp root) and removes it on a clean close, only if its own pid is named. It is advisory: the
   lock, never the record, decides who holds the store, and a record whose socket does not answer is
   stale. The hello-ack carries the worker's `appVersion` and `channel` and, to a host client once the lock is
   held, `dataDir`: the resolved data folder it serves (null on the spawn pipe, whose hello precedes
   the bootstrap).
4. `boot()` starts two tiers *(cited as `§2 boot step N`)*. The **durable** tier holds every
   Corestore-session handle plus the recorders the teardown writes through, and closes **last**:
   1. `Store` → identity unlock → `runMigrations('durable')` → `maintainLocalBees` → `SpaceKeysVault` → `ProfileBee` →
      `SpacesBee` → `DownloadsBee` → `PendingTransfersBee` → `MountsBee` → `IntentsBee`.
   2. `AuditLog`: writable before anything worth recording. A failed start loses rows, never boot.
      Then `ActivityFeed` (the `event:activity` push and the connectivity watch), started whether
      or not the log did, so notifications never depend on the log's bee.
   3. `FileRecipients` → `ServeLedger`, so each closes before the one it writes into: the ledger's
      close hands a serve that completes during teardown to the recipients, whose close drains the
      write and its `serve.completed` row into the log.
   4. `OwnCatalogs` → `PeerCatalogs`.

   The **runtime** tier closes first:
   5. Manifest caps and `runMigrations('content')`, before any publish scan or overlay index open.
      Then `FileWatchers`, ahead of everything that arms a watch (below), then `MountsRuntime` is
      constructed without side effects, then `OverlayBackend` (the download engine built per
      lifetime, never at import), `PublishService`, `OwnedFolders`, `ForeignMirrors`,
      `EchoGuardPurge`, `PeerWatch`.
   6. Interrupted-leave resume → `intents.recover()` → download-root hydration → membership
      backfill. This comes after every reconciler registers and before the swarm, so a topic join
      cannot re-arm a space the pass is about to forget.
   7. `MemberViews` before the swarms: a handshake that lands on the registry's no-op defaults reads
      every peer as disconnected, and without a seeded tombstone set a membership request is
      mishandled.
   8. `Swarm` → `ContentSwarm` (needs the control DHT) → `applyRelayConfig()` on **both**, because a
      relay on the control swarm alone leaves file bytes unrelayed. Swarm hooks are `require()`d
      constructor deps, so a missing hook fails boot by name. Then leftover sweeps, topic joins and
      pending-leave replay.
   9. `MountsRuntime` starts: it resumes mounts and arms the 60 s probe (`mount-point-gone` ↔
      restart). Then `Sweeps`.
   10. `cleanupOrphanedData()` runs only after everything else starts. Opening catalogs mid-startup
       leaves an owner that answers IPC but never serves. It must also follow the content migrations
       (they copy from plaintext catalogs) and the overlay start (overlay keys are `[]` while it is
       down). It **hard-deletes cores** — §14.
   11. `Supervisor` last, so it stops first. It recovers a *unit* inside a subsystem, never a
       subsystem, because every holder of a replaced subsystem would keep a dead instance. It
       abandons rather than drains, because a socket carries all of a peer's cores and a stalled
       `close()` never settles. The stall test is **no progress**, not elapsed time
       (`src/shared/core/pass-liveness.js`). The durable tier is unsupervised. Escalation: 2 bad
       probes condemn a unit, which gets at most 3 recoveries (`src/shared/core/supervision.js`) →
       10 uncaught errors in 60 s exit with `WORKER_EXIT_UNSTABLE`, latched
       (`src/shared/core/crash-backstop.js`) → the renderer respawns with backoff (5 retries, gives
       up after 3 unstable lifetimes in 10 min; then requests fail fast).
5. Register handlers; `ipc.start()` flushes frames queued during boot.
6. Every attaching client gets `event:worker-ready` (`{ epoch, head }`) and then `event:state` or
   `event:profile-needed`, computed per client so a reloaded renderer still receives them.

**Shutdown.** A closed pipe detaches the client. `src/worker/connection-lifecycle.js` then stops the
worker when the closed pipe is the spawn pipe, whatever socket clients remain, because those reach
it through the host that just went. A headless worker has no spawn pipe and stays up with no client
attached; its stop is a `shutdown` request or a stop signal. The desktop app never sends either to
a back end it attached to rather than spawned: quitting the app only closes its connections. A socket client that stays silent through a `keepalive` and its
grace (30 s + 10 s, `src/shared/core/ipc-liveness.js`, on the health tick) is detached, which
aborts its in-flight work and closes its socket. A `shutdown` request
does the same. `safeShutdown` keeps the first reason's exit code, aborts in-flight requests, and
runs `root.close()` under a 4 s hard deadline. `close()` pauses the supervisor, broadcasts departure,
stops the file watchers and halts publishing before anything closes (the departure datagram must
leave UDX before sockets drop, and no file event may reach a closing data layer). It then waits a **ref'd** 150 ms (an unref'd timer would empty the loop for an in-process
caller) and closes the runtime tier and then the durable tier, each within its own budget. The one
part of a stop that waits on the network is the swarms' leave-taking: withdrawing each topic's
announcement from the DHT and closing the swarm servers, about half a second a topic on the public
DHT. It is a courtesy (connected peers were told by the departure broadcast, and an announcement
nobody withdrew lapses by itself), so both swarms' leaves start together as the stop begins and are
waited for once, for at most a second, by the control swarm's close; past that the DHT node is
destroyed under them (`src/shared/network/swarm-goodbye.js`). Left one topic after another inside
the content swarm's close, three spaces spent the whole runtime budget and every subsystem after it
was skipped, so the store closed under hundreds of open sessions. `Store`
close names any Corestore session still open. Downloads need no suspend step: pending rows (§3.4)
rebuild resume state.

**File watchers** (`src/worker/watchers/`). They start and end with the worker, so a worker with no
window attached still notices a changed file, and a respawned worker re-arms every watch from its
records (the resume passes, the mirror loops, the loose rehydrate) rather than taking any over.
`FileWatchers` is the subsystem: `MountsRuntime` arms an owned folder (`watchOwned`), the mirror
verbs a mirror (`watchMirror`), the loose publisher a loose file (`watchLoose`), and each event goes
straight to the data layer's handler for its kind (`handleOwnedFsEvent`, `handleMirrorFsEvent`,
`handleLooseFsEvent`). A watcher fault never reaches the worker: an arm that throws and an event
whose handling fails are each logged and dropped, and the reconcile re-derives what was lost.
`watch-host.js` is the sole owner of the watcher package (`chokidar4bare`, which loads `bare-fs`
under Bare). Options are per instance, so it keeps a native and a lazy polling instance and routes
by `looksLikeNetworkPath`, because a native watch on a network mount emits nothing and fails
silently. It also stops a watcher after 5 errors in 10 s. A watch the OS has no budget for
(`ENOSPC` past the inotify limit, `EMFILE`) raises one error per path it could not arm; those never
count toward the storm, and the host logs one `watch-degraded` line and keeps serving every path it
did arm. `folder-watchers.js` keys roots by `shareId` (owned) or `spaceId:shareId` (mirror);
`loose-file-watchers.js` fans a path's events out to every space watching it. The
`testFileWatchersOff` lever runs the same bookkeeping on an engine that never reports and registers
the `event:*-fs-event` requests (`src/worker/ipc/test-fs-events.js`) through which a test delivers
its own file events; without the lever no client can.

**Durable intents** (`src/shared/core/intents.js`). A flow spanning stores writes
`intent/<kind>/<id>` first and deletes it last. The reconciler registered for that kind
(`src/shared/folders/folder-intents.js`) finishes it idempotently at next boot. Recording is
best-effort: refusing the user's action over bookkeeping is worse. A reconciler that throws keeps
its record. An unknown kind is left untouched, so a downgrade cannot eat a newer build's work.
`space:leave` keeps its own `leaving` marker but shares teardown order with the boot pass via
`src/shared/spaces/membership/leave-state.js`.

**Bounds** (runtime-config levers; `0` disables). `downloadConcurrency` (6) gates fetches through a
FIFO semaphore with express lanes for user clicks, so a reconnect backlog cannot start a scheduler
per pending row. The download engine and the mirror both hold their slot through one bracket,
`runGatedFetch` in `src/shared/transfer/overlay/fetch-run.js`. Files up to 256 KB have a lane of
their own, four times as wide, because a folder of them is bound by round trips. What one owner is
asked for at once is budgeted across every producer (`ask-budget.js`): below the point where its
serve pacer refuses, at the rate an owner from before the pacer answers when it behaves like one,
and for no further small file while it owes more than it delivers in three seconds, so a slow link cannot
queue a file past its stall timeout. A mirror decides its files one at a time and only fetches them
together, starting from one; `name-reservations.js` holds the names of the files under way, so the
result is the one a serial walk gives. `peerFrameBurst` and `peerFrameMaxBytes` meter and cap **every** peer frame before
decode. `peerCatalogCacheLimit` (64) is a refcounted LRU; watchers and reads pin entries, because
eviction closes live handles.

**Contract package** (`src/shared/contract/`). The request, event, error, frame, limit, status,
`Scope` and audit-kind vocabulary that all three runtimes share. Its `.js` files import only
siblings, so esbuild, Bare and CJS `require()` can all load them. They are JSDoc-typed `.js` because
neither Bare nor CJS main rewrites `.js` specifiers to `.ts`; the `.ts` files there are type-only.
Enforced by `test/unit/contract-package.test.js` and `test/typecheck/contract.assert.ts`.

**Handler table** (`src/shared/core/handler-table.js`). Registering a name
`src/shared/contract/requests.js` does not declare, or registering one twice, **throws at boot**.
Payloads are validated before the handler runs, and a bad one is refused with `INVALID_ARGUMENT`.
Fields are required unless marked `optional`, `null` counts as missing, and `max` is a transport
bound.

**Import-time rules** (nothing done at import is reachable by any `close()`): no module-level
timers, since periodic work goes through a subsystem's `this.timers` (eslint
`moduleLevelTimerRestrictions`, `test/invariants/module-level-timers.test.js`); no import-time
construction that arms a resource; and no TDZ in an import cycle, since each cycle member must
import first in a fresh Bare process (`test/integration/import-time.test.js`).

---

## 3. Data Model

All persistent state lives in one Corestore at the worker bootstrap's `storage` path
(`src/shared/core/store.js`). Every bee is `utf-8` keys / JSON values. Each bee is owned by one
`Subsystem` that opens and closes it; a handle must be closed by its owner, never probed by whoever
cached it, because a Hyperbee whose store closed underneath still reports `closed === false`. Every
prefix scan uses `prefixRange` (`src/shared/core/bee-keys.js`), never a `'\xff'` bound.

| Bee | Owner | Replicates | At rest |
|---|---|---|---|
| `profile` | `src/shared/spaces/profile.js` | yes — peers read it | plaintext |
| catalog `space-catalog-<spaceId>-<driveSuffix>-e1` | `src/shared/shares/own-catalog.js` | yes — members read it | SCK at the space's epoch |
| `spaces-meta`, `downloads-meta`, `pending-transfers`, `mounts-meta`, `audit-log`, `reclaim-meta`, `app-migrations` (`LOCAL_BEE_NAMES`) | one module each | never | `deriveContentKey(M,'metadata-bees')`, core keyPair from `name + '/v2'` |
| `intents` | `src/shared/core/intents.js` | never | **plaintext** (not in `LOCAL_BEE_NAMES`) |

A new local bee must be added to `LOCAL_BEE_NAMES`: `createLocalBee` throws otherwise, and the list
drives the plaintext→encrypted metadata migration and the leftover-scan wanted set. The `/v2`
keyPair exists because a plaintext core can never be reopened with an `encryptionKey`.

Local bees are append-only. They open with `alwaysDuplicate: false`, so a put whose stored bytes equal
the current value's appends nothing. History that already exists is reclaimed at boot, before any
holder opens a bee: `maintainLocalBees` (`src/shared/storage/local-bee-rewrite.js`) rewrites a bee
whose history is at least 20 MB and at least 4× its fresh size, **in place under its own key**. It
copies the live entries (as stored bytes) to a `name + '/rewrite-scratch'` core, verifies, flushes
the store, marks the bee in `app-storage/.local-bee-rewrite.json` with its fork and the scratch's
length, `truncate(0)`s and refills it, verifies, flushes, unmarks and purges the scratch; the boot
compacts afterwards. The key never changes because a new key is invisible to any build that
predates it. Every marker is settled before any new rewrite starts: an unmoved fork means the
truncate never landed and the bee is intact, otherwise the bee is refilled from its scratch, and a
restore that cannot complete fails the boot. A bee under 20 MB is never scanned, a larger one is
scanned again only after 20 MB of growth, a bee with more than 64 MB of live data is left alone,
and the stored-bytes-per-live-byte overhead each copy measures is kept with the verdict. A user's
"Free up" (below) lists bees in the state file's `requested`; the next boot rewrites each of those
holding at least 1 MB of history, whatever the automatic floor and ratio, and clears the list.

**Storage accounting** (`src/shared/storage/storage.js`, `storage-history.js`, `src/worker/ipc/storage.js`).
`storage:info` walks the store and the data folder around it, and attributes the store per space,
to the overlay index, the Activity Log and the download history from per-core on-disk estimates
(`storage-breakdown.js`). Replaced records (stored minus live, per local bee) take a stream over every
bee, so they are measured by `storage:measure` and the sweeps' 6-hourly tick, kept in `reclaim-meta`
as `storage-history`, and read back on every `storage:info`; history of bees whose own row already
carries it is not counted twice. The screen shows them inside Other. A measurement ends in `event:storage-updated`, a poke on the
`storage` scope. `storage:free-up` compacts the index and requests the rewrite of every bee over the
1 MB bar; the renderer then restarts the worker when any were requested. Main keeps its own half:
every update pass ends in a prune of the update store (`src/main/update-cache.js`), which clears every
blob block the latest version's files for this platform do not reference, clears every core outside
the drive the updater follows (the drive of an earlier update link), and compacts that store;
`updater:cache-info` / `updater:prune` expose it.

### 3.1 Profile bee (`profile`) — replicated

The profile core's key (`core.key`, the hash of its single-signer manifest — not the signer public
key) **is the peer identity**. Only this peer writes it; every row below is authored by the
profile's owner.

| Key | Value | Rule |
|---|---|---|
| `displayName` / `avatar` / `publicKey` | string / JPEG data URI or null / core-key hex | avatar is 160×160, capped by `maxAvatarBytes` |
| `caps/<feature>` | `true` | capability flag, below |
| `member/<spaceId>` | `{ active, ts }` | liveness; a departure is written as `active:false`, not deleted, so its `seq` marks the log position after which this peer's vouches are discounted. Readers treat absent = inactive |
| `approved/<spaceId>/<joinerKey>` | `{ ts }` | authorization vouch; grow-only, retracted only by `del` (`revokeApproval`) |
| `request/<spaceId>/<joinerKey>` | `{ displayName, avatar, ts }` | join-request receipt, so every member sees the banner |
| `denied/<spaceId>/<joinerKey>` | `{ ts }` | dismissal; wins over the receipt by LWW on `ts` |
| `invite/<spaceId>/<inviteId>` | `{ autoApprove, expiresAt, created }` | reusable until expiry; revoke = `del` (§5) |
| `share/<spaceId>/<shareId>` | `{ id, type:'owned-folder', name, displayName?, owner, spaceId, createdAt, contentMode:'overlay', catalogKeyEnc, catalogEpoch, deletedAt? }` | how peers discover shares. `name` is immutable (it keys claims and pending rows; `displayName` is the label). Delete = tombstone `deletedAt`, so "owner removed it" ≠ "not replicated yet" (§7) |
| `mirror/<spaceId>/<shareId>` | `{ shareId, state:'syncing'\|'synced'\|'paused', mountedAt, ts, unmirroredAt? }` | written by the mirroring peer; soft tombstone `unmirroredAt`; per-key serialized RMW (`src/shared/folders/mirror-records.js`) (§7.3) |
| `drive/<spaceId>` | participation id hex (§3.5) | deleted in the same batch as the `member/` departure |
| `loosecatEnc/<spaceId>` + `loosecatEpoch/<spaceId>` | catalog key hex + int (absent ⇒ 0) | written in one batch that also deletes plaintext `loosecat/<spaceId>`, so exactly one form is ever set |

`member/`, `approved/`, `request/`, `denied/`, `invite/` are gated by `caps/membership-manifest`;
`share/` by `caps/folder-shares`; `mirror/` by `caps/folder-mirrors`. The two tombstone fields
differ (`deletedAt` vs `unmirroredAt`); reading the wrong one turns an unmirror into a fresh mirror.

**Capability flags, not versions.** When a feature's missing data must read as "unknown" rather than
"no", it publishes `caps/<feature> = true` **before** its first data key. With no flag, readers
treat the data as unknown. A flag is never reused for an incompatible meaning. Flags let independent
features ship and retire independently, which one version field cannot. Absence that is already
unambiguous (no avatar) needs no flag.

**Reading peers' profiles.** The process holds exactly one long-lived session per peer
(`src/shared/spaces/peer-profile-watch.js`), whose `append` listener drives admission re-evaluation,
the share-list refresh, the end of downloads from a folder the peer removed (`removed-shares.js`) and
the audit observer. A leave that purges the peer's cores releases it
first (`forgetUnreferencedPeerCores`), and the next admitted handshake opens it again. Every other
read is `withPeerBee`
(`src/shared/spaces/peer-bee.js`): open, pull head, read, close, under one deadline and a
session-level timeout so an abandoned read cannot pin the core. Budgets:
`src/shared/core/runtime-config-schema.js` (`peerReadTimeoutMs`, `interactiveReadTimeoutMs`,
`admissionReadTimeoutMs`).

### 3.2 Spaces bee (`spaces-meta`) — local

| Key | Value |
|---|---|
| `space/<spaceId>` | space record (below) |
| `left/<spaceId>/<memberKey>` | `{ leaveTs }` — a leave we observed; keeps the leaver subtracted from our fold across restarts until a strictly-later `member/` ts |
| `leaveapplied/<spaceId>/<memberKey>` | `{ ts }` — the stamp of the last leave we applied for that member; it outlives the tombstone, so the departure still in our copy of a returning member's log is not applied a second time |
| `pendingleave/<spaceId>` | `{ topic, ts, members }` — our leave not yet acked by any co-member; re-announced until one does, and our own core served to the listed roster over the replay (§6) |
| `recipient/<spaceId>/<shareId>/<memberKey>/<relPath>` | `{ contentHash, ts }` — a member holding a verified copy of OUR file, at the latest version they reported (`src/shared/transfer/file-recipients.js`); cleared with the space |

`spaceId` = first 16 hex chars of the 32-byte topic. The record always holds
`name, icon, topic, created, members, driveSuffix, schemaVersion:2, downloadFolder`; every other
field is a single-writer latch listed in the header of `src/shared/spaces/space.js` (e.g.
`status:'pending'` until the grant, `epoch`, `leaving`). `downloadFolder` is where this space's
downloads go: seeded from the app's folder for new spaces when the record is created or joined,
backfilled at boot for older records (the seed in its normalized spelling, NFC on macOS), and
changed only through `src/shared/transfer/download-folder-choice.js` behind
`src/worker/download-folder-push.js` (any download that names a folder, the controls-row button,
Edit Space). A named folder is validated first and committed only once the request is accepted, so
a refused or mirrored request changes nothing; a download result whose folder became the space's
carries `folderChanged: true`. A pick that changes nothing writes nothing, a failed write of the
recent list is logged and fails nothing, and every change is announced (`event:state`, the settings
reconcile, the reveal roots). A folder named for a space that no longer exists installs nothing
(`SPACE_NOT_FOUND`). `space:update` validates, then renames, then commits the folder, so the pushed
spaces list carries the new name, and it records `space.updated` only for a name or icon change.
Nothing falls back to the app's folder while a space has one. `schemaVersion !== 2` is a legacy space and
is refused. `members` holds the *other* members, each with `publicKey`, `displayName`, `avatar`,
optional `looseCatalogKeyEnc` + `looseCatalogEpoch` (or plaintext `looseCatalogKey` from a
pre-encryption peer) and optional `status`. Every record write goes through one per-space promise
chain (`mutateSpace` / `mutateMembers`), because concurrent handshakes would otherwise lose roster
updates.

`driveSuffix` (random 8 bytes hex) is minted on create/join and names both the participation id and
the own catalog core. A leave deletes the record, so a rejoin mints a fresh suffix: peers see a new
participation and a new catalog, and stale blocks under a reused deterministic key can never
resurface.

### 3.3 Downloads bee (`downloads-meta`) — local

`downloads-meta` has three namespaces, told apart by prefix (`src/shared/transfer/files.js`):

| Key | Value |
|---|---|
| `<spaceId>:<filePath>` | claim `{ downloadedAt, localPath, hash, destDir, destDev }` — `localPath` is the real landed path, `destDir` the download folder it landed under, `destDev` that folder's device id at settle |
| `verified:<spaceId>:<shareId>\|<relPath>` | `{ hash, at, local, mtime, ino }` — `local` is mount-relative for a mirror, absolute for a download; `mtime`+`ino` fingerprint the exact file the hash was proven on (`src/shared/transfer/verified-copy.js`) |
| `src:<spaceId>:<filePath>` | `{ sourcePath, addedAt }` — where a file we own lives |

A claim is a hint and the disk is the truth, re-checked on every listing in the order fixed by
`src/shared/transfer/download-claim.js`: file gone and its volume gone ⇒ report not-downloaded but
**keep** the claim; file gone, volume present ⇒ prune; content hash moved upstream ⇒ prune. The
volume is present when the claim's `destDir` exists, or when the nearest existing parent of a
missing `destDir` sits on the claim's `destDev` (the folder itself was deleted or moved, so the copy
reads Available); a claim without `destDev` keeps a missing folder as an absent volume. A listed row
reads `detached` ("Drive not connected", and where it was saved) only when the kept claim names
that row's content (claims are keyed by name across owners, so the hashes must match) and its owner
is online (`isDetachedCopy`, `transfer-status.js`). A copy counts wherever it was downloaded to.
`src/shared/core/paths.js` answers each space's folder and three lists: the folders downloads go to
next (mount overlap), the folders the Download-to menu offers (the drive probe), and every folder
that holds a download (reveal, the boot sweep), the last rebuilt at each boot from the pending
rows' `destDir` and the active spaces' claims (one `prefixRange` scan per space; a claim from
before claims named their folder adds its copy's folder). A leave clears the claim and `verified:` rows
(`cleanupDownloadHistory`); `src:` rows are not cleared.

### 3.4 Pending-transfers bee (`pending-transfers`) — local

`pending-transfers` rows are keyed `<spaceId>:<filePath>`, one per in-flight or interrupted
download; field sets are built in `src/shared/transfer/overlay/download-start.js`
(`pendingRowFor`) and the channel's per-kind `pendingExtra`
(`src/shared/transfer/overlay/overlay-channel.js`): a loose row carries `inPlace: true` +
`shareId: '__loose__'`, a folder row `overlayShare: true` + its catalog key. Those fields are what a
build owns a row by; none is ever renamed. `finalPath` is the collision-avoided landing
path from which `<finalPath>.mirall.part` and the resume journal derive; `bytesTransferred` lets the
UI show `paused-*` / `error` and partial progress without a live transfer. `destDir` is the download
folder the row lands under: a row with bytes keeps it while it can be reached and otherwise adopts
the space's folder; a row without bytes keeps it only while it waits (no folder named, no error) —
a request that names a folder moves it there, and a row that failed before its first byte follows
the space's current folder, so Retry acts there (`keepsOwnFolder` and `landingRoot`,
`download-job.js`; an intent row a click keeps follows the same rule). The convergence tick reads a
row's folder only for a fault that depends on the destination, at most once per folder per 60 s.
`layout: 'tree'` marks a folder file, which lands under `<destDir>/<folder name>/<relPath>`; a row
without it lands flat by base name, which is every loose file, a folder row written before folder
files kept their subfolders, and a click whose tree path this host cannot hold (a segment Windows
refuses); a batch refuses such a file. A resume keeps the layout the row began with, a tree row's
preflight probes the download folder rather than the folder it creates below it, and a deleted
row's partial, flat or tree, goes with the row unless a remaining row or a live slot holds that path
(`partial-sweep.js` `discardRowPartials`). The boot sweep reads each root shallowly, all roots at
once, each read bounded at 5 s, and each mirror in full, from the types in its folder listings: it
runs before the first answer, so it makes no call per file. A republish restart discards the old
path's partial only when no live slot holds it. Every write to one row
goes through a per-key lock (`createKeyedLock`), including the leave purge, so a progress tick can
neither strip an error verdict nor resurrect a row for a left space. Rows clear on completion,
cancel/discard and leave.

### 3.5 Participation id and loose-file lifecycle

One id per (member, space, participation):
`Hypercore.key(deriveParticipationKeyPair(M, spaceId, driveSuffix).publicKey)`
(`src/shared/core/identity-keys.js`). No core backs it. It must stay byte-identical to the key of a
Hyperdrive named `space-drive-<spaceId>-<driveSuffix>`, because that is how every existing peer
knows the member — a pin test holds it. On the wire it keeps the name `driveKey` (the identity
binding signs `noise||driveKey`, §16) and in the profile the row `drive/<spaceId>`. A pending joiner
has none, which is how the send path picks `membership:request` over `handshake`.

#### Loose-file status

`src/shared/transfer/file-listing.js` folds five signals into one row per file: own/peer catalog
entries, the claim (re-verified against disk), the pending row, owner presence, and live engine
state (pure rules in `src/shared/transfer/transfer-status.js`). Status is always re-derived by
`files:list`, never pushed; progress is only `event:decoration`. Both listings report from one
vocabulary (`FILE_STATUS`); "Shared by you" is derived from ownership in the renderer's badge map,
never sent.

| Status | Signals |
|---|---|
| `synced` / `publishing` | own entry with / without a hash (+ active publish) |
| `queued` | own entry without a hash, waiting for a publish slot |
| `preparing` | peer entry without a hash |
| `downloaded` / `modified` | verified claim; `modified` = a verified record whose size (mirror: or mtime) no longer matches |
| `downloading` / `verifying` | live engine / `event:decoration` phase |
| `paused-interrupted` / `paused-offline` | pending row, no `errorCode`, owner online / offline |
| `remote` / `unavailable` | peer entry, no pending row, owner online / offline |
| `error` | pending row with `errorCode` |

Rows collapse per content hash by `STATUS_RANK` (`src/shared/transfer/file-dedupe.js`); a hashless
row keys on owner + path, so a shared name never merges two owners' files.

`files:list` answers the same envelope as `share:list-files` (`ContentListing` in
`src/shared/contract/responses.ts`). A loose listing is never truncated; it is incomplete when a
member who is online could not be read in full, and every stalled read — online or not — marks the
space for the convergence tick's re-poke (`src/shared/transfer/list-deficits.js`).

The three readers of a peer catalog that are not listings, `share:folder-info`, the mirror's mount
preview and `space:storage-summary`, read it through `readShareCatalog`
(`src/shared/shares/share-listing.js`), so a stalled or failed peer read marks the space the same
way, and each answers `complete`. Folder info and the preview are incomplete on any stalled read:
the reader is about to mirror, and a floor matters even while the owner is away. The storage
summary follows the loose rule: only an owner who is online makes it incomplete. Once it has read a
share whole it keeps the share's bytes and moves them by what changed
(`src/shared/shares/share-totals.js`), or reads it whole again when so much changed that this is
cheaper. It does so without asking the owner for a newer head: it is incomplete when a change this
device was told of cannot be read, not when an online owner stops answering.

#### Publish, share-wait, download

Mechanics are in §4.5, §7.2 and §7.6; these are the data-model invariants.

- **Publish in place** (`src/shared/transfer/overlay/loose-publish.js`): the file stays at
  its real path; nothing is copied or chunked over IPC. Only admission (name,
  `MAX_LOOSE_FILES_PER_SPACE`, the `src:` row) holds the space lock, never the hash. A hashless
  placeholder entry goes out first, so peers render `preparing`.
- **The loose-file limit stays at 100 per member and space** because each loose file is watched on
  its own (`watchLoose`). Raising it needs its own measurement of those watchers; many files are
  what a folder share is for.
- **A loose file's folder plays the part a folder share's root plays** (`looseSourceState` in
  `src/shared/folders/disk-presence.js`). The file gone from a folder that is there is a delete,
  confirmed within one sweep pass (a second look after 2 s, not a second pass a minute later) and
  seen at once by the watcher. The folder gone (an unmounted share, an unplugged disk) is ambiguous
  and never a delete: the entry and its `src:` link stay, the owner's row reads `source-missing`
  with Locate file…, and the sweep's probe re-publishes or retires it when the folder answers again.
- **A mount point left behind is not a folder that was emptied.** An unmounted drive can leave its
  mount point as an empty folder, which reads like everything in it was deleted. So a loose file and
  an owned mount keep the root of the volume they were read from (`src/shared/folders/volume-root.js`),
  recorded only while the source is there, and a folder whose volume is gone reads as unavailable
  whatever else lies in it, unless one of the few files remembered from that volume is there: then the
  disks were laid out anew, as on a restored computer. A drive mounted inside a shared folder is
  recorded the same way, and only its own files wait. For a link, the volume is its target's. One
  recorded before its drive was next seen has no root and is not protected.
- **After a restore, a loose file is missing until it was seen here.** A backup brings the links, not
  the files, and their folder often exists before they are copied back. A restore marks the store
  (`src/shared/core/restore-mark.js`), a link made under another mark whose file is not there reads
  as unavailable, and the link takes the store's mark once the file is found. An owned
  folder follows the same mark, kept on its mount: until every listed file was in the folder once, one
  that is not there is counted (`missing` in the index status) and stays shared, whichever path would
  retire it. A deletion made meanwhile reads the same, so it waits too; remembering each file seen
  since would tell them apart, at a record per file for a short phase. The wait ends when nothing is
  missing and the catalog is no longer held, or when the owner withdraws what is
  (`owned-folder:withdraw-missing`). Members are not told which files are missing.
  A polled network path that stops answering is reported once and never trips the watch host's
  storm cut-off, which would stop every other loose file's watch with it.
- **sources-unavailable** `{ profileKey, spaceId, seq, shares, loose }` is an owner's snapshot of
  the folders and loose files it cannot read right now, sent on change and after every handshake,
  never persisted (`src/shared/network/source-availability.js`). A member keeps the newest per
  owner, only from that authenticated owner and only for its own rows; the claim lapses with the
  owner's presence. A member's row then reads `source-missing`, and every transfer rule reads it as
  the owner being offline, so a download waits and resumes on the source's return. Names past a
  32 KiB budget are left out of the frame: those files read Available, as before this frame.
- **share-wait** `{ profileKey, spaceId, shareId, relPath, cancel? }` is unicast by a member whose
  fetch hits a null `contentHash`. The owner accepts it only from an authenticated sender connected
  in that space, and only for its own still-unhashed entry
  (`src/shared/network/share-wait-intake.js`). It is never persisted or audited; limits are in
  `src/shared/transfer/share-wait-set.js`.
- **share-received** `{ profileKey, spaceId, shareId, relPath, contentHash }` is unicast by a member
  whose download of the owner's file settled verified; an owner it cannot reach yet keeps it in a
  bounded in-memory outbox flushed at the owner's next handshake. The owner accepts it only from an
  authenticated sender in that space and only at the hash it currently advertises
  (`src/shared/network/share-received-intake.js`). A serve whose bytes, on top of the downloader's
  reported resume floor, cover the file notes the same recipient for a peer that never confirms;
  a mirror's fetches are excluded there. A mirror is a recipient per file through its own
  share-received notices, which the owner notes quietly when the sender's mirror record says it
  mirrors that share: its completion is audited once, as `mirror.peer_synced`. Any other
  first-time recipient is recorded as `serve.completed`; a partial pull records nothing.
  Recipients are owner-only and never replicated.
- **Download** (`src/shared/transfer/overlay/overlay-download.js`): observers see no file
  or a complete file, never a partial under the real name. The pending row is written before any
  byte moves. A name counts as taken if the file or its `.mirall.part` exists, so a download never
  overwrites a user file or adopts another transfer's partial. Pause keeps partial, journal and row;
  cancel/discard removes all three. The boot sweeps delete only partials and journals that no row
  references.

### 3.5b Audit-log bee (`audit-log`) — local, never replicated

| Key | Value |
|---|---|
| `evt/<seq, zero-padded to 16>` | record (`SCHEMA_VERSION` in `src/shared/audit/audit-record.js`) |
| `by-space/<spaceId>/<seq padded>` | seq — space filter index |
| `by-device/<seq padded>` | seq — index for rows with no space (device connectivity) |
| `seen/<beeKeyHex>` | version of a peer bee already turned into rows |
| `pstate/<kind\|person\|space\|id>` | `'on'`; absence = off — last recorded peer-subject state |
| `nstate` | last recorded device-connectivity episode; absence = healthy |
| `config` | `{ enabled, retentionDays, maxEntries }` |

Grammar: `src/shared/audit/audit-keys.js`. `seq` is a monotonic local counter, never `Date.now()`,
and zero-padded, so one reverse range scan is both the newest-first listing and the pagination
cursor, and a clock jump cannot reorder rows. Rows snapshot the names they show, because nothing can
be joined at render time: a left space's record is gone and a peer's name needs that peer online.
A search matches the participant names and the subject's names and paths the row shows
(`src/shared/contract/audit-subject.js`, read by both the query and the renderer). The query derives
that text from the row, so rows of every version match alike; the stored `search` is a capped copy
for the export. It excludes the kind, so stored text stays locale-neutral. The renderer resolves a
typed term to the kinds whose translated label or sentence contains it and sends them as
`searchKinds` beside `search`; a row passes the search when its text contains the term or its kind
is listed. Both sides are folded by `foldSearchText` (`src/shared/contract/text-fold.js`: lowercase,
then NFC), so a name Finder stored decomposed matches its composed spelling. `kinds` is a separate
strict filter the search cannot widen. Each kind carries an attribution tier
(`src/shared/contract/audit-kinds.js`): A first-party, B authenticated peer action, C derived from a
peer's replicated bee (authorship proven, time self-reported). No event class scales with file count;
a per-kind token bucket collapses overflow into one `audit.suppressed` row.
The episode kinds are capped per person per day as well (`src/shared/audit/episode-cap.js`: absences
in `presence-episodes.js`, relayed stretches in `relay-episodes.js`), with one marker on the
transition into the cap.

Retention prunes by age and count at boot and on an interval. Pruning bounds rows, not bytes:
`core.clear()` over a pruned range is unsafe because Hyperbee interleaves index nodes with value
blocks, and a cleared prefix strands nodes the live tree still points at. `audit:purge` is the one
path that reclaims bytes: `truncate(0)` in place, then a store compaction. It writes back `config`
and `seen/` and drops `pstate/` and `nstate`. It never recreates the core, because a recreated core
returns a stale corestore tracker whose storage is gone and later reads hang
(`src/shared/audit/audit-reclaim.js`). The log survives a space leave, a deliberate exception to §6,
because a disputed space is when the trail matters.

**Transfer timing.** A `transfer.completed`, `transfer.failed` or `serve.completed` row carries
`timing` (`TransferTiming` in `src/shared/contract/responses.ts`): start, end, active time, pauses,
the best five-second rate, and for a transfer over a minute a 48-step speed curve with its pauses.
It lives on the row rather than in a store of its own, so it is kept, searched and deleted with the
row and nothing else retains it; with recording off there is none, and the owner's recipient record
(`file-recipients.js`) keeps no duration either. Active time leaves pauses and stalls out, so the
average is the speed while moving; it is kept on the pending row (`transfer-timing.js`) so a resume
after a restart continues the same transfer. A folder download is the sum of its files' rows, and a
mirror's per-file syncs carry none: a mirror has a start (its own rows) but no end. Nothing sums the
rows into totals: the per-kind rate guard drops rows in a burst, so a total would undercount. The
organization's forwarding sends no timing (`forwardedEvent`, pinned by
`test/unit/managed-forwarded-events.test.js`).

**Observing peer actions** (`src/shared/audit/peer-records-observer.js` classifies,
`src/shared/audit/peer-records-watch.js` writes). A peer's profile bee and catalog are append-only,
so "what changed" is `createHistoryStream` from `seen/<bee>`. Three rules keep this correct:
- Baseline at registration, after a head sync. Baselining lazily swallows the first act; baselining
  before the head arrives turns the peer's existing catalog into a flood of rows.
- Emit only on a durable `on`/`off` flip per subject (`pstate/`), because one act is many puts. A
  mirror record is re-put on every state change and at the peer's boot.
- Relevance gates: share and file events only for spaces we are in, mirror events only for our own
  shares. Folder-share catalog rows are excluded, so one mount is one act. Only `__loose__` entries
  become file rows.

### 3.5c Space-activity bee (`space-activity`) — local, never replicated

| Key | Value |
|---|---|
| `space/<spaceId>` | epoch ms this device last saw activity in the space |
| `seeded` | `true` once the times were seeded from the audit log |

`spaces:list` is ordered by it, most recent first; a space with nothing seen ranks by `created`,
which is when this device created or joined it (`src/worker/space-projection.js`). It is fed from
`record()` and `recordResolved` before the recording switch and the rate budget, for the
`SPACE_ACTIVITY_KINDS` only (content and membership; never connectivity, security or settings), and
from folder-share changes, which write no rows: an own publish or retire that changed the catalog,
and an append to a member's catalog this device already held (`src/shared/audit/space-activity.js`).
So the order is not a history the user can switch off, and turning recording off does not freeze
it. A join request counts once until it is settled, however often the joiner knocks. The time is
when this device saw the act, never a peer's clock, so a wrong clock cannot pin a space first. A
change caught up after a start or a reconnect therefore reads as now, deliberately: it is news to
this device, and its author's time cannot be trusted. A member's folder share is only watched once
something reads its catalog (a listing, a download, a mirror), so edits in a share nobody here has
opened do not move the space until it is.
It is bookkeeping for backups (no hint, no snapshot of its own) and appears in no report that
leaves the device. The ⌘1-9 shortcuts deliberately do not follow it: they number favorites only,
oldest first (`src/renderer/model/space-shortcut-order.js`), so activity never moves a digit; only
a favorite toggled, or a favorite before it left, does. A space that is not a favorite has no
digit, so a number never appears on a space the user did not pin. The renderer holds the grid's order
while the pointer is over it or focus is in it (`src/renderer/model/held-order.js`), so a card never
moves under a click or a Tab, and a push re-sorts the list only when the order or a card's "now"
would change (`src/worker/space-order-push.js`).

### 3.6 Mounts bee (`mounts-meta`) — local

| Key | Value |
|---|---|
| `owned-folder-mount/<spaceId>/<shareId>` | `{ spaceId, shareId, mountPath, ignore[], createdAt, status, lastError, indexPaused, lastScanCompletedAt? }` |
| `foreign-folder-mount/<spaceId>/<shareId>` | `{ spaceId, shareId, ownerKey, mountPath, enabled, attachedAt, status, lastError, syncedPaths, renamedPaths, initialScanCompletedAt? }` |

Owner: `src/shared/folders/mount-store.js`. Every create, read-modify-write and delete goes through
one per-key record writer, so an hours-long pass can never write back a stale whole record over a
pause or unmount. An owned mount's `status` is derived from activity, fault and `indexPaused` and
set only through `setOwned*`; `patchOwnedMount` refuses it (§7).

### 3.7 Share catalogs, encryption at rest, single-writer

Each member has **one catalog per space** — a replicated, SCK-encrypted Hyperbee holding every file
it shares there, folder shares and loose files alike:

| Key | Value |
|---|---|
| `file/<shareId>/<relPath>` | `{ size, mtime, contentHash, contentSeq? }` (`contentHash` null while hashing); removal = tombstone `deletedAt` |

Loose files use shareId `__loose__` (`src/shared/transfer/transfer-id.js`). The catalog key is
published in the share record (`catalogKeyEnc` + `catalogEpoch`), in `loosecatEnc/` +
`loosecatEpoch/`, and in the handshake as `looseCatalogKeyEnc` + `looseCatalogEpoch`; the field-name
convention has one owner, `src/shared/shares/catalog-keys.js`. The `…Enc` field name itself tells a
reader to decrypt with the SCK of that epoch. A catalog's name derives from the **saved** space
record, so its key is published only after the record put — publishing earlier forks a divergent
core. A node's `seq` is the re-publish generation marker (`classifyEntryNode`): a member's download
records it, and a different seq under the same hash reads as a remove and re-add, which ends the
download. The one re-write that is not a publish is the mtime refresh a deep pass makes for a file
unchanged by hash (`refreshMtime`); it names the block it carries forward in `contentSeq`, and that
is the seq a reader takes. A release that predates the field reads the node's own seq and drops the
download, and an owner that predates it writes none.

Peer catalogs are opened read-only by key, cached, and read in parallel under one interactive budget
(`src/shared/shares/peer-catalog.js`, §4.3). No peer drive is ever opened; file bytes travel only
through the overlay backend, addressed by content hash (§7.6).

Each member writes only its own logs, so there are no write conflicts and aggregation happens at
list time. Loose files are therefore a union with no convergence on a contested path and no
cross-peer delete, and third-party removal is not modelled (`src/shared/spaces/membership/fold.js`).
Multi-writer work (shared read-write folders, roles, cross-peer delete) is to use **Autobee**
(`holepunchto/autobee`), never Autobase; it is not built. Two known constraints: its view is
`hyperbee2`, not the `hyperbee` the catalogs use, and it pins one static `encryptionKey` at open, so
rotating the SCK inside a view needs a per-version encryption provider.

Status-bearing writes follow the rule in `.claude/lessons.md` (no silent `.catch` on a write that
encodes status or intent).

## 4. Networking

### 4.1 Hyperswarm topology

Main's OTA updater runs its own Corestore and a client-only swarm on the upgrade drive
(`src/main/updater.js`). The worker runs two swarms over one store and one DHT node:
- **Control** (`src/shared/network/swarm.js`) joins each space's random 32-byte topic. It carries
  `mirall/handshake`, and Corestore replication once the socket carries an admitted member (§4.2).
- **Content** (`src/shared/network/content-swarm.js`) joins
  `hash(topic ‖ 'mirall/content-plane/v1')`. It carries only the overlay channel and authenticates
  with its own signed `mirall/content-hello`. It has its own Noise identity, so bulk bytes never
  head-of-line-block control traffic. The derived topic stops each swarm from dialling the other's
  identity.

A socket that arrives while we hold no topic is destroyed before any handshake code runs.

### 4.2 Protomux handshake

All channels open synchronously before `channel.open()`, because Protomux will not pair a channel
opened after the remote's (`src/shared/network/peer-connection.js`). The vocabulary is
`src/shared/contract/peer-frames.js`, and routing is `src/shared/network/frame-intake.js`.

**Replication gate** (`src/shared/network/replication-gate.js`). Corestore replication is the one
exception to that rule: it attaches only once the socket carries a peer admitted to a space we share,
or one we exchanged a membership grant with (either side of it). A core key is all a peer needs to
ask for a core, and the profile key rides every handshake, so before that point a socket is served
nothing. That closes the plaintext profile bee and catalog cores to strangers, pending joiners and
tombstoned leavers. Two reads need records before the socket may replicate, and attach only the
cores they read to that socket: a pending joiner checking a granter or denier against the fold attaches the
roster cores the walk from the creator reads, and a member applying a leave attaches the leaver's
own core (a replayed leave arrives on a socket that never replicates). A channel opens only when
both ends pair the core, so the leaver holds its own core (`holdPeerCore`) on every socket its
departure has to be read over but that it has not admitted: the parked socket of a roster member
still in the gate (an unverified inviter is parked as soon as its bound handshake arrives), and,
for a replay, the socket of a roster member whose bound handshake names the purged space. The
pending-leave marker keeps the roster for that. A leave whose read still fails is read again a
bounded number of times while the frame's socket stays open: a peer that vanished holding an older
copy of the leaver's core keeps the head request until its own socket times out.
Protomux rejects a hypercore channel the remote opens before we attach, and the remote does not ask
again until its core next turns downloading, so the gate remembers what the socket asked for and
offers those cores from our side on admission.

An admitted socket is not handed to `store.replicate`. The gate does for it what the store would:
it answers each ask for a core, offers the cores we are reading at admission, and offers a core we
start reading later on every admitted socket. Which core reaches which socket is therefore decided
in this one module, core by core. Known limitation: this rests on calls neither library documents
(corestore's `_attachMaybe`, `cores` and `watch`; hypercore's `replicator.attachTo`, `attached`,
`downloading` and `ondownloading`), so `test/raw/selective-attach.test.js` pins their behaviour and
`test/integration/replication-gate.test.js` the gate's use of them. A Holepunch update that turns
either red changed something the gate depends on.

**What an admitted socket is served.** A space's catalog goes only to a socket that carries a
member of that space (`socketCarriesMemberOf`, the peers a handshake seated on that socket). A core
no space names as a catalog, which is a profile with its membership records, goes to every admitted
socket. Since a catalog key is self-asserted, two spaces can name one core; it is then served only
where each of them has a member. The other reading, any one of them, would let a member of one
space widen who receives a catalog of another by claiming it, while this one lets a false claim
only narrow it. A refusal is silent and looks like a core we do not hold, so membership cannot be
probed, as on the content plane. An ask that is refused, or made before the peer's handshake for
the space arrived, is remembered and offered once the peer is in the space, because the remote
does not ask twice.

When a peer stops being in a space with us and its socket stays open, for another space or another
peer on it, the gate takes that space's catalogs off the socket (`withdrawOn`, called where a leave,
a removal or our own leave detaches the peer from the space); a socket left with nobody admitted
is closed as before. Hypercore has no call that stops one core on one connection, so the gate
unpairs the core with `replicator.detachFrom` and closes the core's channels itself. Two details
decide whether that leaks. The channels are found by iterating the mux and matching
`channel.userData.replicator`, because a channel that is still opening has no peer yet. And they
are closed a second time after the socket's open, because a core attached in the same turn gets its
channel only then. `test/raw/selective-detach.test.js` pins all of it, with the same warning as
above for a Holepunch update; `core.unreplicate` (holepunchto/hypercore#959) would replace it.

A member on a release before this rule is served like any other member and may ask for anything;
the rule is ours alone, so it needs nothing from the remote. What such a member holds, it still
hands to every socket it admits, and it takes no notice of a removal. A space's file lists
therefore stay inside the space only between devices that enforce this, which the removal
dialog counts as "not enforcing" (`enforcesRemoval`). `test/flow/removal-mixed-versions.test.js` runs a
removal with such a member in the space, and as the one removed.

Known limitations: a catalog left on disk after a failed purge is no longer named by any space
after a restart, so it is served like a profile until the leftover sweep removes it; and a catalog
that a second space claims only after it was attached stays on that socket until it closes, since
nothing tells the gate that the index grew.

| Frame | Fields |
|---|---|
| `handshake` | `profileKey, driveKey` (participation id), `displayName, topicRef`, `looseCatalogKey` \| `looseCatalogKeyEnc`+`looseCatalogEpoch`, `creator?`, binding `sig, signerKey, signerNs` |
| `membership:request` | `profileKey, displayName, avatar, topicRef, inviteId`, binding. Sent instead of `handshake` while we are pending |
| `leave` / `leave-ack` | `topicRef, profileKey, ts`, binding / `topicRef, profileKey` |
| `presence` | `profileKey, topicRef, offline?` |
| `membership:cancel` / `membership:cancel-ack` | `topicRef, joinerKey, profileKey`, binding / `topicRef, joinerKey, applied` |
| `membership:deny` | `topicRef, profileKey`, binding |
| `membership:removed` | `topicRef, profileKey`, binding, `by` (the remover), `removals` (`by, seq` of each that stands). To a peer an owner removed, from whoever refuses it |
| `space-ref` | `topicRef`. Sent instead of an identity frame to a socket that has not named the space |

`membership:grant/deny/cancel/removed` go to `handleMembershipControl` (`src/worker/ipc/membership.js`) with
the space already resolved. The swarm answers `membership:cancel-ack` itself.

**Naming a space.** No frame carries a space's topic. A frame that names a space carries
`topicRef = hash('mirall/topic-ref/v1' ‖ sender Noise key ‖ topic)`
(`src/shared/network/topic-refs.js`), and the receiver matches it against its own topics under the
socket's remote Noise key. The reference is useless without the topic, is never the DHT key, and
differs per sender, so two members' frames for one space cannot be linked. A frame that names a
space any other way names nothing.

**Proof before identity.** A socket that has not yet named a space by reference is sent only
`space-ref` for it: it learns how many spaces we hold, never a participation id, catalog key or
creator root. The first frame in which it names the space is answered with our identity frame and
any pending leave or cancel for it, and `leave` and a member's `membership:cancel` go only to sockets
that named the space, by reference; the ack answers by reference too. Every node answers a
`space-ref` with its identity frame.

**Binding.** `handshake` and `membership:request` must carry a signature by a key that
manifest-hashes to `profileKey`, made over this socket's Noise key. The handshake form also covers
`driveKey`, with a fallback to the Noise-only form (`src/shared/network/handshake-guard.js`, §16). A
captured signature therefore cannot be replayed onto another connection.

**Deciding on a request.** `membership:cancel` and `membership:deny` name their sender the same way,
in the Noise-only form, and a frame whose binding does not prove the key it names is dropped. A
cancel is applied (tombstone, banner cleared, ack) only when its sender is the joiner withdrawing its
own request, or a verified member of the space clearing the banner after its own deny. A pending
joiner always applies a deny from the invite's inviter or the creator it names. A deny for a space
we are not pending in does nothing. A frame that names no sender is dropped. Another member's deny counts only when the fold rooted at the creator holds that
member, walked like a granter's over the approval chain the denier lends with the deny and names in
`rosterPath` (each roster core it reads is attached to the denier's socket, never our own); a deny
replayed to a reconnecting joiner lends it too. When the newest version of a record on that chain
cannot be read, because its author went offline before anyone had all of it, both sides read it as
far as the denier holds it. So a deny can count although a write nobody online has removed the
denier: at worst the joiner loses a request it can make again. A grant hands over a key and names a
creator, so it is vetted against the newest version only. With no creator named, only the inviter counts
(`cancelVerdict`, `denierVerdict`, `src/shared/spaces/knock-policy.js`).

**Budgets** (defaults in `src/shared/core/runtime-config-schema.js`). Every frame first passes a 64
KiB size cap and a per-socket budget **before** `JSON.parse`, because parsing is the work being
bounded. Identity frames then pay a dual-lane budget. The lane is chosen by resolving the space the
frame names (a memoized hash compare, no signature work), and only a matched frame pays for the
ed25519 verify. The matched lane's burst (8 + 3 × topics *this
socket* matched) grows with the spaces the peer has proven it shares, not with our own space count.
Buckets are keyed by Noise key. A ban destroys the socket, and the firewall refuses the key until
the swarm closes.

**Admitting a handshake** (`src/shared/network/handshake-apply.js`):
- Nothing is admitted while we are pending, or on a topic we hold only to replay a leave.
- `admitMember` (`src/shared/network/admission-gates.js`) admits a known or peer-approved member and
  cross-checks the creator root. Anyone else becomes a converging join request. A tombstoned leaver
  is ignored.
- `event:member-joined` fires before the persist so the UI unblocks. `members-updated` fires after
  the persist, and always, because a handshake is a presence arrival.
- A reciprocal handshake goes to a peer new to the space. It also answers a duplicate once
  `dupReciprocalFloorMs` has passed, because the duplicate means the peer never admitted us.
- A newly joined topic reuses existing sockets and fires no `connection`, so `joinSpaceTopic` sends
  its handshake on every live socket.

**Leave frame** (`src/shared/network/leave-protocol.js`). It is applied only for a peer held in
`space.members` or one whose leave was already applied (`isLeft`); anyone else is dropped silently,
before the binding check. It is accepted only if the sender controls
`profileKey` on *this* socket, shown by the auth index or by the frame's own binding. The binding
survives the teardown race that clears the index, so a third party still cannot evict a member. The
handler runs in order:
1. Adopt the leaver's vouchees (skipped for an already-tombstoned leaver). Only a leaver the fold
   authorizes (before the view's first fold: a verified roster member) has vouchees to adopt, and
   the fold already counts its approvals, so adoption never confers new trust. If the leaver's
   record is unreadable, apply nothing and let replication retry.
2. Tombstone the leaver. Durable tombstones are capped at `maxMembersPerSpace` per space: at the cap
   the ones the fold no longer authorizes are cleared first, and a space full of authorized ones
   keeps the new tombstone in memory only (no ack).
3. Revoke our vouch.
4. Ack, but only if the tombstone and revoke landed durably.
5. Revoke the leaver's serve grants.
6. Detach the peer from that space. A socket left carrying nobody admitted is closed, because
   closing is the only way to stop its replication. The leaver's profile bee is captured first
   (bounded), so we can re-host its departure to members that were offline.

A plain disconnect never prunes membership.

**Replay lanes.** Two frames are re-sent on every new connection, over a re-joined purged topic,
until acked:
- an unwitnessed leave, kept as a durable `pendingleave/` marker;
- a withdrawn join request, kept in memory for at most 30 attempts.

### 4.3 Peer catalog caching

Peer catalogs (§3.5) open lazily by key, decrypted with the SCK of the record's epoch. They sit in a
refcounted LRU, pinned while read or watched (`src/shared/shares/peer-catalog.js`). One read budget
per peer covers head sync and drain. If the head sync spends it, the drain reads with `wait: false`,
so an offline owner costs one budget and rows already on disk still surface. Catalog appends drive
foreign mirrors (§7.3) and re-drive pending downloads (§4.5).

**Which space a catalog core belongs to** is kept in memory by discovery key
(`src/shared/shares/catalog-spaces.js`), so replication can ask it about a core without a read. It
is filled at boot from the catalogs on disk (`CatalogSpaces` in
`src/shared/storage/space-catalog-cores.js`, before the swarm starts), when an own catalog opens,
and when a peer's catalog key is resolved for a space, which is the one place every such key passes
with its space, and before the core is opened: a core is offered the moment it is read, so the
index has to know it by then. A leave forgets the space last, after its catalogs are purged. A
member's catalog key is self-asserted, so two spaces can name one core: the index keeps every claim
and the replication gate (§4.2, "What an admitted socket is served") decides what several mean. A
core it does not know is not a catalog of a current space.

### 4.4 Disconnect & multi-socket handling

A peer that reconnects on a new socket is re-pointed before the old socket's `close` runs.
`handleDisconnect` therefore skips any peer whose `peer.socket !== socket`. On a genuine disconnect
it emits `member-left` and `files-updated`, clears the lease and drops the entry. Pending rows stay,
and in-flight fetches derive `paused-offline`.

**After a sleep** (`src/shared/network/wake-recovery.js`). Peers stop re-dialling about a minute
after we go quiet, Hyperswarm never re-dials a peer it had accepted, and a lookup skips a peer whose
dead socket still counts as connected; without help the next chance is the 10-12 minute topic lookup.
dht-rpc's `wakeup` starts the recovery: every open socket on both planes is probed with a keep-alive,
the silent ones are dropped, and the people on them are looked up. `wakeup` is only a gap of more
than 15 s in a 5 s tick, so a stalled worker or a clock change raises it too. That is why sockets are
probed first instead of all dropped, at a cost of about 1.5 s. It works in a worker without a window,
which Electron's `powerMonitor` would not reach. Known limitation: where timers stop during sleep
(Linux) the tick, and so the recovery, comes up to 5 s after the wake.

### 4.5 Pause / resume transfers

Recovery is **level-triggered**: reconnects (a handshake or `content-hello`), catalog appends and
the convergence tick re-drive durable pending rows. The one exception is a holder that stalls
without disconnecting, which produces no level change. For that case the engine retries on its own,
with 3 s doubling backoff, and parks after `STALL_RETRY_DRY_LIMIT = 3` attempts that bank no new
bytes. While a retry is pending, the paused event still fires with `retrying`; the decoration frame
terminates and the OS notification is withheld.

The tick reads the rows in one scan that serves both its re-drive and its stalled-owner rescue, and
the scan cedes the event loop on a loop budget, because a batch writes a row per file. A row can
therefore change under the scan: the tick starts nothing from what it scanned, it only names the
(owner, space) whose reconcile reads the rows again. An unchanged bee is no reason to skip the scan,
because the answer also depends on the owner's presence, the pause markers and the folder's state.

| Case | Rule |
|---|---|
| Parked behind the fetch gate | The engine holds the slot but no fetch runs; the listing reads `waiting` (`transferPhase`), and the gate's admission re-derives it as `downloading`. A click takes the express lane; a batch (`share:read-files`, `files:download-many`) and Resume All (`transfers:resume-all`) take the bulk lane, so `downloadConcurrency` bounds it and the rest wait |
| Owner offline mid-fetch | Not terminal. The partial and row are kept; status derives `paused-offline` / `paused-interrupted` |
| Owner reconnects | `OverlayBackend.resumeForOwner` re-drives that owner's rows of every share, loose and folder, in one pass. Active, user-paused and still-terminal rows are skipped. The destination is the space's *current* folder |
| Republish | The superseded in-flight hash is cancelled and re-fetched |
| `EHASHMISMATCH` → `TRANSFER_CHECKSUM` | Terminal, because the same holder fails the same way. Only the user's Retry or a republish re-attempts it |
| `TRANSFER_PERMISSION` (errno **and** a refused probe write) | Terminal until the folder accepts a write. The same errno on a writable folder is the retryable `DOWNLOAD_FAILED` |
| Folder missing / disk full, refused by the preflight | Re-driven without a Retry once the preflight would pass |
| Disk full from a write's `ENOSPC` | Waits for Retry, because no free-space reading outranks the write that failed |
| Other error | `DOWNLOAD_FAILED` until Retry |

The terminal set and its clearing rules live in
`src/shared/transfer/overlay/fetch-policy.js` and
`src/shared/transfer/overlay/download-faults.js`.

**The engine's durable-write policy is deliberately not uniform:**

| Write | On failure | Why |
|---|---|---|
| `recordPending` at start | throws; `start()` fails | without the row, a crash loses the transfer |
| `clearPending` on completion | warn | the downloaded claim decides status; a stale row costs one read |
| `clearPending` on discard | rethrown before anything destructive | a live row whose partial is gone would auto-resume from zero a discarded transfer |
| `recordPendingError` | never throws; the code is held in memory | suppresses auto-resume until restart |

### 4.5b Transfer trace

A recording of what a transfer was doing, for telling a slow path from a slow engine. It is off in
every ordinary run: the **test run file** (`transfer-test.json` beside `settings.json`,
`src/shared/core/test-run-file.js`) is read once at worker start as a fourth runtime-config source,
below the bootstrap frame and above the settings, and is the only thing that turns it on. The file
is written whole by a test script and never by the app, so removing it restores the shipped app.

- **What is recorded** (`src/shared/transfer/trace/`). Once a second while a fetch or a serve is
  running: every transfer connection's transport figures (window, round trip, packet size,
  retransmits, timeouts, buffer sizes; not kernel drops, which udx never counts), each fetch's and each served peer's engine
  counts (`HyperOverlayV2.traceSnapshot()`), and the worker's loop lag and CPU. Events are written
  as they happen: a connection opening, closing or changing path, a fetch or serve starting and
  ending, a holder handing chunks back, the watchdog firing, a drain wait abandoned, a path check
  starting and ending, and a periodic background job that ran long, by name
  (`src/shared/core/job-timing.js`): loop lag says the worker was held, the job says by what.
- **Both sides record.** The congestion figures exist only at the sender, the request and stash
  figures only at the receiver; one side alone cannot separate them.
- **No identifying data.** `trace-record.js` builds every line from an allow-list of numbers, flags
  and closed vocabularies. A connection and a transfer are per-session numbers; the destination
  path that keys a transfer stays in memory. `test/unit/transfer-trace.test.js` holds that.
- **Bounded on disk.** `transfer-trace/trace.ndjson` in the data folder is set aside as
  `trace.previous.ndjson` at its size limit, replacing the one before.
- **It changes nothing it measures.** No default moves with it, and with no sink installed every
  hook in the transfer path returns at once and no listener is attached.
- **The same file sets the transfer levers** (`testRunToRuntimeConfig`): the per-holder in-flight
  cap, the verified-chunk stash size and the UDP socket buffer sizes, each a whole number in a fixed
  range, read once at worker start. They exist so one test session can try several values without a
  build per value. No shipped default moves: a value changes in code only after a trace has shown
  it to be the cause.
- **The same file can defer a serve after a drain** (`deferDrain`, `createDrainWaiter` in
  `engine/protocol/transport-probe.js`). The transport times a round trip with the event loop's
  cached clock, which stands still while it reads a batch of datagrams. A chunk sent from inside
  the stream's drain callback can be acknowledged at the same reading; the transport then takes
  the path for ten times shorter than it is and throttles itself to 4 packets for ten seconds.
  Deferred, the serve continues on a later turn of the loop. It is a lever and not the default
  because the cause is in the transport library and this only moves our own sends out of the way:
  it stays a lever until a run on a real path shows what it changes.
- **The path check** (`src/shared/transfer/path-check.js`) sends a fixed amount of generated data
  over a content connection with the engine left out: no file, no hashing, no scheduler. Set beside
  a transfer of the same size it tells the path from the engine, on machines where no measuring
  tool can be installed. Its channel is opened only when the file turns it on, so both peers must
  carry the lever, and the sending side serves only a socket a member has authenticated on.
- **It ships in released builds, unlisted.** A slow transfer is diagnosed on the build the person
  already runs; a separate diagnostic build would need a deployment before the first measurement.
  There is no setting, flag or UI for it, so only the test run file reaches it.

### 4.6 Startup reconnection

Boot order is `src/worker/boot.js`. Three constraints in it are load-bearing:
- Interrupted leaves complete **before** the membership backfill, which would otherwise re-assert
  `active:true` (§6).
- Member views start **before** the swarm, so the first handshake sees seeded tombstones.
- The relay is applied **after** both swarms exist (§4.8).

After that come topic joins for non-leaving spaces and then the pending-leave replay. The orphan
sweeps run last (§14).

### 4.7 Presence & liveness

`connectedPeers` answers "where to send". A **presence lease** answers "who is online"
(`src/shared/network/presence-leases.js`). A handshake marks the lease. A 5 s heartbeat refreshes
it, and a disconnect or an `offline:true` presence frame clears it. The TTL is 15 s and set by the
receiver, so a peer cannot extend its own lease. The TTL catches silently dead sockets, and its
expiry re-emits the roster and file hints.

Durable changes reach the renderer as scope-only hints, coalesced into `event:reconcile { scope }`
(`src/shared/core/hints.js`, mapped by `POKE_SCOPE` in `src/shared/core/ipc-events.js`). The UI
refetches the scope, so a lost hint costs latency, never correctness.

### 4.8 Blind relay

Mirall only chooses which relay key hyperswarm's `relayThrough` supplies, and when. Noise runs end
to end over the relayed stream.

- **Slot.** `network.relay` holds `{ publicKey, kind: 'open'|'private', label, enabled, lastTest }`,
  and `network.relayMode` is `'off'|'auto'|'always'` (default `off`). There is one slot because
  hyperdht picks among several keys at random, without health checks.
- **Ticket.** A ticket is 69 bytes, z-base-32 encoded to exactly 111 chars behind `mirall://relay/`:
  - byte `[0]` version = 1;
  - bytes `[1..33)` relay key;
  - bytes `[33..65)` member seed;
  - bytes `[65..69)` checksum: the first 4 bytes of the blake2b hash of bytes `[0..65)`.

  The codec is `src/shared/network/relay-ticket.js`, a frozen contract shared with `mirall-relay`
  and pinned by a shared test vector. The 111-char gate is **not** redundant with the checksum: the
  last char is 3 slack bits, so a paste missing it decodes to identical bytes. Wire errors are
  `invalid-format` / `unsupported-version` / `checksum-failed`. The app adds `incomplete-invite`.
- **Identity.** A ticket's seed derives the DHT `defaultKeyPair`, which is the key the relay roster
  matches. `swarm.js` builds the `hyperdht` node itself because hyperswarm cannot set that key. Open
  relays use a random per-boot key. Peer identity is unaffected. The seed keys the node only when the
  relay in force at start is private (`memberSeedFor`, `src/shared/network/relay.js`), so an
  organization's locked open relay never sees the member key either. The key is fixed for the life
  of the worker, so a node presenting the member key never installs an open relay (`installableRelay`),
  and a lock that arrives or leaves while the app runs owes a new worker (`relayRestartOwed`, read
  through `network:relay-restart:get`). The renderer makes that restart itself, once no transfer is
  moving, and then says so in a toast that stays until dismissed (`useRelayRestart.ts`): the person
  did not cause the change, and the relay stays withheld until the restart, so asking first would
  only leave them without a relay for as long as the question stood. A change the person makes in
  Settings keeps its own notice and button.
- **Seed at rest.** The seed is stored in `relay-ticket.enc`, mode `0600`
  (`src/main/relay-secret.js`), in one of two forms: under `safeStorage`, or sealed (`{ v: 2 }`,
  XChaCha20-Poly1305 under a `crypto_kdf` subkey of the identity KEK), which a runtime without
  Electron can read (`src/shared/core/relay-seed.js`). A new vault is sealed, inside the store, once
  the store exists (*Where they are written*, below); before that it is written under `safeStorage`
  beside the store. Main brings an older vault inside and sealed at its next start once the store
  exists (`settleRelaySeed`); only main can open the `safeStorage` form. The worker reads a sealed
  vault itself after unlock (`readRelaySeed` in `key-files.js`), and the seed main sends in
  `identity:unlock` is used only when it cannot, for a vault main could not convert. A read never
  rewrites the file. It is a bearer credential: it stays out of `config.json` and is never returned
  to the renderer or to the command line. The worker's `network:set-relay-ticket`
  (`changeRelay` in `src/worker/ipc/network.js`, with `src/shared/network/relay-seed-vault.js`) is
  the single writer of vault and slot, so the app and the command line change a relay the same
  way; a vault only main can open is refused with `RELAY_SEED_NEEDS_APP`. A crash between the two writes
  must leave the *visible* failure, a config naming a missing seed. Today the vault is written first
  on add as well as on remove, which meets that rule only on remove.
- **Missing identity.** A config naming a private relay does not prove the seed is live. If the seed
  is missing, `setRelayThrough` (`src/shared/network/relay-install.js`) refuses with
  `identity-missing` and stays direct, because routing every dial into a roster refusal is worse
  than no relay.
- **Install.** `setRelayThrough` installs on **both** swarms; on control alone, handshakes connect
  and transfers stall.
  - `off` installs no function.
  - `auto` relays after a failed punch or on a randomized NAT.
  - `always` relays every dial, best-effort, because the punch underneath can still go direct.
  - `auto` and `always` also offer our key to dialers, except a private relay's: a stranger would
    get a refusal indistinguishable from an outage.
- **Existing connections keep their path.** The relay is chosen per dial and per inbound handshake.
  `network:set-relay` (`src/worker/ipc/network.js`) asks `relayMismatch`
  (`src/shared/contract/relay-apply.js`) whether live connections contradict the new mode. If they
  do and nothing is transferring, it reconnects, and it replies with `{ mismatch, reconnected }`. A
  pinned-identity change needs a new DHT node, so `relay:set` reports `identityChanged`, and the
  renderer restarts the worker via `pear:restartWorker` (`src/renderer/hooks/useRelayApply.ts`).
  The renderer always sends the slot as saved, with `deferApply` set while that restart is pending;
  the worker marks an identity change pending itself, holds the flag until the restart clears it,
  and installs through `installConfiguredRelay`, which withholds a private relay until its identity
  is live (`installableRelay`, `src/shared/network/relay.js`). Removing the relay is the exception: it is
  applied live, private or open, and clears any pending restart on both sides (`restartOwed`,
  `src/renderer/model/relay-apply.js`). The member identity is `dht.defaultKeyPair`, presented
  only to the relay itself (peers authenticate `swarm.keyPair`), so with no relay it is idle until
  the next start. An open relay added to a node still presenting a member identity
  (`isRelayIdentityPinned`) asks for the restart, as replacing a private relay with an open one
  does, because an open relay must not learn that identity: until the restart such a node installs
  no relay at all and connects directly. `testRelayReachable` dials with the node's own key only
  for the installed private relay, and with a throwaway key for any other.
- **Relay settings in the Activity Log.** Each saved relay change is one tier-A self row: `relay.added`, `relay.replaced`,
  `relay.removed`, `relay.turned_on`, `relay.turned_off` or `relay.mode_changed`, target kind
  `relay`. `network:set-relay` diffs the config before and after the save
  (`src/shared/audit/relay-config-change.js`), and the renderer calls it only after `relay:set`
  succeeded, so a refused save records nothing. A slot change outranks the mode change riding with
  it, and a save that only stores a probe verdict or a new label records nothing. Rows name the relay by label and
  the masked key (`src/shared/contract/relay-key.js`), never the full key.
- **Provenance.** hyperdht discards which relay carries a stream.
  `src/shared/network/relay-observe.js` wraps `blind-relay`'s `Client.from` and records the relay
  key per raw stream on `'pair'`. `src/shared/network/relayed-connections.js` classifies each socket
  once, on both planes:
  - `own` when this side supplied the relay (the pairing initiator), or when the peer named the key
    we are live on;
  - `adopted` otherwise. Comparing keys alone would call a peer's relay ours whenever both sides
    configured the same one.

  Only `supplied` connections can be moved by a reconnect. A peer-supplied relay comes straight back
  on redial, so `off` cannot end it, and Settings names those members instead. An entry drops on
  `close` or on udx `'remote-changed'`, because hyperdht keeps punching and moves the same socket
  direct. `members:reach` folds this per person across both planes
  (`src/shared/network/member-reach.js`).
- **Activity Log.** The log folds the path per person, as `members:reach` does, over the same socket
  list (`src/shared/network/member-sockets.js`). `src/shared/audit/relay-episodes.js` writes one
  `network.peer_relayed` per relayed stretch, once a socket has held the relay for
  `relayAuditDwellMs`. When a socket leaves its relay, the person's path is read one dwell later, off
  the close handlers: `direct` writes `network.peer_direct` with how long the relay carried them, and
  `relayed` keeps the stretch. A disconnect writes nothing and keeps the stretch until the person's
  next handshake, so a direct return closes it and a relayed one continues it. The newest path row
  therefore matches the roster once both have settled. Rows store the relay key masked
  (`src/shared/contract/relay-key.js`), the form Settings shows.
- **Probe.** `network:test-relay` waits for the `blind-relay` channel to open, not just a Noise
  connect, so a wrong key fails at configuration time.

---

## 5. Invitation Mechanism

1. `createSpace` draws a random 32-byte topic. The `spaceId` is its first 16 hex chars.
2. `joinSpace` (`src/shared/spaces/space-lifecycle.js`) records a **pending** space. The envelope's
   `c` becomes a provisional `creatorKey`. Nothing is announced before the grant.
3. The joiner sends `membership:request`. The approver's `membership:grant` carries the SCK and the
   authenticated creator root. `materializeSpace` then publishes the participation id and
   loose-catalog key, and from then on the space handshakes normally.

### 5.1 Invite envelope formats

`src/shared/contract/invite-envelope.js` is the only codec. It has no imports and a hand-rolled
UTF-8 layer, so the renderer, Bare and main (via `import()`) all decode identically. `decodeInvite`
first peels a `mirall://join` link, then tries v0, then v1, else returns `null`. `encodeInvite`
emits v1.

- **v0 (compat)** is 64 hex chars (the topic), case-insensitive, with dashes stripped.
- **v1** is unpadded base64url of UTF-8 JSON:

| Key | Meaning | Rule |
|---|---|---|
| `v` | version | `1` |
| `t` | topic | hex64, required |
| `n` | space name | truncated to 80 |
| `o` / `d` | inviter key / name | `d` only with a valid `o` |
| `c` | creator root | hex64 |
| `s` | schema | emitted if ≥ 2; accepted 1–2 |
| `a` | auto-admit | literal `1` |
| `id` | invite id | hex32 |
| `x` | expiry | positive int, ms epoch |

Every field but `t` is an unauthenticated hint. The minting member's invite record and the grant are
authoritative.

The hints seed display state only. A fresh pending join shows the `o` inviter on the roster flagged
`unverified` (`src/shared/spaces/member-standing.js`), and every admission, approval, grant, serve
and listing decision reads the verified roster. The first settled fold after the grant either
confirms the inviter (the flag clears) or drops them. Re-pasting a link into a space already held
adds no one. While pending, a `membership:grant` is honoured from the `o` inviter, the `c` creator,
or a key that the member set rooted at `c` holds. Any other granter is refused before the root
reconcile. A grant to someone who is already a member can only hand over the key of a later epoch
(§ Space content key).

### 5.2 Deep-link delivery

`mirall://join/<code>` or `mirall://join?code=<code>` launches or focuses Mirall and pre-fills Join
(`src/main/deeplink.js`).

| Platform | Hookup |
|---|---|
| macOS | `setAsDefaultProtocolClient`; cold and warm links both arrive via `open-url` |
| Windows / Linux | Cold start: the URL is an argv positional, split off before `paparam` so a strict parse cannot bail (`src/main/boot-argv.js`). Warm start: `requestSingleInstanceLock` + `second-instance` |
| Linux | AppImage: `integrateXdgLinux` rewrites the per-user `.desktop` (`%U`, `x-scheme-handler/mirall`) on each launch. deb: the package owns the entry, and `retireXdgAppImageEntry` removes a shadowing per-user one |

Main buffers links until the preload's subscribe calls `deeplink:flush`. The renderer routes them
invalid → expired (60 s grace) → already a member → join (`src/renderer/model/deep-link-route.js`).

**Security.** The topic is a shared secret, so a code lets its holder *knock*, never read. Peers
never repeat it on the wire (§4.2), so a socket learns no topic it did not already hold. A deep
link carries exactly the authority of pasting its code. Read access still needs approval (§16).

---

## 6. Space Leave & Cleanup

`space:leave` (`src/worker/ipc/space-leave.js`) handles a **pending** space with the cancel replay
(§4.2), not a teardown. For a materialized space it closes the member view and runs a background
teardown, answering the renderer within 12 s. Durable steps come first, and a stall is logged with
its phase.

1. Write the **`leaving` marker** (`markSpaceLeavingDurable`). It is the first durable act, so a
   crash later is completed at boot.
2. Run **`runLeaveTeardown`** (`src/shared/spaces/membership/leave-state.js`). Boot recovery runs
   the same sequence:
   1. `clearOwnMembership` deletes `member/<S>`. It runs **before** the leave frame, so that
      co-members who apply the frame can already re-host the delete.
   2. Stop owned mounts, then await `stopPublishingForSpace`. A cancelled publish still writes its
      revert, and that write must precede the purge.
   3. Tombstone our share ads, so a rejoining co-member cannot read them back.
   4. Unmount foreign mounts.

   The membership delete is a hard gate at boot and best-effort live. The other steps are
   best-effort.
3. Run the **ack flush** (500 ms floor, 2 s cap). The floor leaves co-members time to pull the `del`
   block. If any member did not ack, a pending-leave marker is armed.
4. `forgetSpaceRecord`: from here the space is gone, whatever fails later.
5. Cancel our fetches, then revoke **serving** (`revokeServesForSpace` + `bumpServeEpoch`) while the
   serve index still resolves. As owner we hold no fetch slots, so without this the content plane
   keeps streaming.
6. Leave the topic and detach the space's peers.
7. Purge history, pending rows, the own catalog, the retired drive, the space row, and unreferenced
   peer cores (§14). Then start one background `compactStore()`, never awaited.

**Interrupted leave.** The marker survives only an interrupted teardown. At boot, before the
backfill, each marked space with members first arms a pending-leave replay, then re-runs
`runLeaveTeardown` with durable-only steps. The steps are: the member delete (a throw keeps the
marker), then mount records (the restart loops iterate mount stores), share ads, the record, and the
space's transfer rows. A `leaving` space is skipped by topic joins, the backfill, `openMemberView`,
`slimSpaces` and `space:members`. A rejoin via `joinSpace` clears the marker.

### Membership reconciliation

Membership is **derived**, never patched as a handshake-time cache. `foldMembership`
(`src/shared/spaces/membership/fold.js`) is a pure, order-independent OR-Set fold over replicated
profile-bee records:

| | Question | Record | Writer |
|---|---|---|---|
| Authorization | in the approval tree rooted at the creator? | `approved/<S>/<joiner>` | the voucher, in its own log; retracted only by deleting the row |
| Liveness | asserts membership? | `member/<S> = { active }` | `p` alone |

A peer is a member only if both hold. Authorization does not depend on the member set, because
otherwise a departure would void every vouch its author wrote, and the creator leaving would empty
the space. The creator is the permanent root, still subject to liveness. A vouch authored after its
author's own departure confers nothing; this is judged from log positions, with no clock. An
approval names the joining it approves and admits only that one, so a record of an earlier
participation can neither admit a later one nor end it; a record that names none (older builds)
stands for any. Discovery uses `.authorized` and `.authors`, not `.members`, so a departed member's
approvees and every owner are still fetched.

The joining is the participation id, which each join mints anew. The joiner sends it with the join
request and writes it into `member/<S>`; the approver writes it into the approval and the request
receipt. Until removal exists, an approval still follows the person: a member who re-grants the key
to a peer, or admits one at the handshake, whose standing vouches all name another joining writes
its own vouch for the announced one (`keepVouchOnJoining`), so the gate and the fold never disagree
about a peer whose leave nobody saw. Taking that away is safe only together with a way to ask for
fresh approval from a peer that already holds the key.

**Roles and removal** (`src/shared/spaces/membership/roles.js`) are statements owners keep in their
own profiles, folded by the same function. A role names a member, and a member is an installation
(its profile key, `owner/<S>/<member>`), not a person. The roles are the space's own (owner,
member), kept apart from any roles a folder may later get, and an owner's removal covers every
folder in the space. Both are so because roles must fit the actor model that comes later: people
and agents are actors with keys of their own, and a space's members are their installations
(*Principals*). Saying something about another person normally needs an ordered log to decide
which of two concurrent statements came first; the fold avoids one with two rules:

- **Seniority settles every conflict:** the creator, then the distance from the creator along owner
  grants, then the key. Owners are worked through in that order. The most senior word on a role
  stands, and a removal counts unless its target is a standing owner more senior than its author, so
  two owners who remove each other leave exactly one, and a space cannot lose its owners that way.
  The creator is never removed or demoted by anyone else, until they step down: a creator who
  stepped down is a member like any other, or they could neither be removed nor get the role back.
- **Stepping down holds until a grant names it:** an owner's own "I am a member" statement stands
  until an owner makes them an owner again with a grant that points at it (its position in their
  own log) and says where their owner statements count again. With no shared clock, pointing at
  the statement is the only way a grant can be later than it; stepping down again is a new
  statement the old grant does not name. A grant from before the stepping down says nothing more
  about the person, so any owner can lift it, and whoever is made an owner again ranks by that
  grant, the creator included. They cannot lift it themselves.
- **A cut replaces the clock:** a removal carries the removed member's log length and fork as the
  remover saw them, and nothing that member writes from there on counts. A demotion's cut does the
  same for owner statements only. An owner's own statements count while they held the role, again
  by position in their own log, so a removal outlives its author leaving. Someone who left and came
  back in another joining is held to what they wrote before the record of that joining. That record
  is their own, so a modified app could write it later. The app of an owner whose word on them
  counts therefore writes a demotion as soon as it reads them back, with the cut at that record
  (`withdrawLapsedGrants`); until such an owner is online, their own record is all there is.
- **A word on a role stands alone:** an owner keeps one statement per member, and a later one
  replaces the earlier. Each therefore carries the stretches of the member's log in which they held
  no role, from a stepping down or a demotion's cut to the place the next grant resumed from
  (`gapsToCarry`), sixteen at most. What the member did as an owner outside those stretches stands
  whatever the word says of them now, and what they wrote inside one never counts. A demotion that
  carries none ends at the member's stepping down; one written that way by a build that carried
  none is not repaired.

- **A space is never without an owner:** when the creator's record is read and nobody stands as an
  owner (the creator left, and so did everyone they named), every member is one, unless a more
  senior owner said otherwise or they stepped down. This is how a space from before roles gets
  its owners when its creator is gone, and it is a property of the records, because devices share
  no moment at which "the members at the time" could be fixed. An unread creator record is not a
  departure, nor is that of anyone they made an owner: until it is read, nobody stands in. These stand-ins rank after the real chain, by distance from the creator along
  approvals and then by key: by key alone, any member could approve an account with a low key that
  outranks everyone, while by distance a newcomer is junior to whoever let them in.
  Someone who has left keeps their place in that order, so what they decided as a stand-in still
  counts and a member they removed stays out; what they write after leaving does not. An approved
  person who never joined has no place in it.

- **A removed member's own app waits for the owners' records alone** (`ownRemovalSettled` in
  `membership/removal-notice.js`): nobody sends it the record of someone let in since, so waiting
  for every record would leave the space there for good. That the remover was removed later does not
  undo the removal.

- **Coming back is an owner's record too:** `readmitted/<S>/<member>` names each removal it lifts,
  by its author and its place in that author's log, and the place in the member's own log from
  which their word counts again. Any owner may lift any removal, so nobody is locked out while the
  remover is away; a removal written afterwards is another removal. What the member wrote between
  the cut and the resume place never counts, because letting someone back in must not also approve
  whoever they vouched for while they were out. If two owners removed the member, both removals
  have to be named. Tying each membership record to the space key in force would make the resume
  place unnecessary; that belongs to key rotation.
- **A readmission stands alone:** an owner keeps one removal and one readmission per member, and a
  later one replaces the earlier. Each lift therefore carries the cut of the removal it answers
  and its own resume place, and an owner's next readmission of the member carries the lifts of the
  one it replaces. Otherwise a second removal would forget the stretch the member was out the
  first time, and a second readmission would bring an earlier owner's removal back. A readmission
  names sixteen lifts at most; past that, the oldest one whose author has removed the member again
  since is dropped, and only its uncounted stretch is forgotten.
- **A role change is told to the member concerned and to the owners,** never to whoever made it
  (`spaces/membership/role-changes.js`). It is read from the records, not sent as a message, so
  each device compares what a settled fold says with the owners it last saw, which it keeps across
  a restart: a change made while the app was closed is told when it starts, and a fold that could
  not read every record tells nothing. A step-down leaves the granting owner's word standing, so
  it is known by the member's own statement being a new one. A device that never saw a space's
  owners takes the first settled fold as given.
- **Handing a space on is a person's decision:** the last owner cannot step down, be removed, or
  leave while the space has other members (`membership/owner-actions.js`, which answers before a
  command what the fold would make of its statement afterwards, so the member list and the worker
  refuse the same things). The stand-in rule above is only the net for what an app cannot prevent:
  a space whose creator already left, a creator leaving on a release that predates owners, two
  owners leaving at once.
- **A creator who comes back outranks the stand-ins,** so nothing they did would count any more.
  The creator's app therefore repeats it in the creator's name on its first settled fold after
  rejoining: an owner grant for each stand-in, and each of their removals with its original cut
  (`keepStandIns`). The removals are repeated, not left to the grants, because grants put the
  stand-ins in key order, where one of them may now outrank the owner who removed them.

The price of a clock-free cut is that a vouch the removed member wrote just before the removal,
which the remover had not seen, falls past it; the person vouched for needs a fresh approval. A
member's vouch never brings a removed member back, and a removed member is not counted as approved. Ordering by time stamps was ruled out because
two devices' clocks decide differently; a log held by the creator, because it works only while the
creator is online.

**A removal applied** (`applyRemovals` in `src/shared/spaces/member-registry.js`). On every other
member's app the removed peer leaves the roster even while connected, loses its serve grants and
its sockets, and is refused at the handshake, the serve gate and the knock (`isRemoved`), whoever
vouches for it. The roster and the connection are put right on every fold, because a peer can slip
in between a restart and the view's first fold; the applied stamp is durable for the same window.
- **Our own vouch is left standing.** The fold counts no approval of a removed peer, so revoking
  adds nothing on an app that applies removals, and it could not be undone: a removal that a more
  senior owner's statement later overrides would leave the member out for good, and the member's
  own vouchees stranded. The cost is that a member on an older release, who reads our vouch and no
  removal, keeps the peer; the removal dialog says so.
- **The removed peer is told, and checks it** (`membership:removed`, naming the remover and each
  removal that stands), by whoever refuses it. Refused everywhere, it can read the owner's record
  nowhere, so the refuser lends it on the refused socket, as a denial lends its roster path
  (§4.2): the profiles of the owners who removed the peer and of everyone whose owner statements
  its fold read, at most 64. The frame names them. A profile cannot be lent up to a point, so
  while it is lent the peer reads whatever its owner writes: one removal is therefore lent three
  times per run of the refuser's app, each for at most 30 s, and later notices lend nothing. A
  socket that already replicates for another shared space needs no loan. The removed app attaches
  those profiles on that socket and folds again; only a removal its own fold finds takes the
  space off (`membership/removal-notice.js`, `onRemovedNotice`). What a member says is never
  acted on, so a member that lies puts nobody out of a space. A frame that lends nothing changes
  nothing: a removed app told only by builds that do not lend keeps the space, refused, until it
  meets one that does.
- **A removal is not undone by a record that failed to load.** A fold that could not read every
  record says nothing about what the unread ones hold. A removal this device applied stays applied
  through such a fold while the record of an owner who made it is among the unread; one failed
  read would otherwise let the removed peer back in on an old vouch.
- **Its own app takes the space off the device as a leave does** but writes no departure and sends
  no leave: the members already hold it as gone, and "left" would be the wrong word in their logs.
  What remains is a local notice (`removednotice/` in `spaces-meta`) until the person has seen it.
- **Only owners see a removed peer's request to come back.** Everyone else keeps the receipt
  unseen, so an owner who is offline still hears of it, and neither a link that admits by itself
  nor a member's approval lets the peer in. A receipt counts when it names a joining nobody
  vouched the peer for: each join is another joining, so that request was made after the removal,
  and no clocks of different devices are compared. Only a receipt that names no joining falls back
  to time: newer than the moment the removal was applied here.
- **The grant that lets someone back in names the removals it lifted,** and their app keeps them
  (`readmittedOver`). Members read the readmission at different times, and one that is behind still
  says "removed" when the returning peer reaches it; without the list that word would put the peer
  out again. A removal written later is not on the list and counts.

**Local tombstone.** A leaver's `del` may not replicate before it disconnects, and the fold would
re-add it. Peers we saw leave go into `lefts` (`src/shared/spaces/member-registry.js`, persisted in
`spaces-meta`). The fold subtracts them and the handshake gate ignores them. A tombstone is **never
replicated**, because it records our own observation, not a claim about a third party. It
self-clears when the leaver writes a newer `member/<S>` (`tombstoneActive`).

**Fold-observed leave.** An approver that was offline during a leave gets no frame. If it kept its
vouch, a later re-assert would silently re-admit the leaver. `applyObservedLeaves` therefore mirrors
the frame handler for any peer that was in `prior` and now reads `active:false`. That is positive
evidence of a leave, which a null, unreplicated or cascade-dropped record is not.
- `prior` is seeded from the durable roster **and** our own approvals, because the roster alone can
  drop a vouchee on a transient null read.
- Adopting the vouchees and revoking our vouch **gate the tombstone**. If either fails, the
  surviving vouch re-seeds `prior` next session, so the retry is self-sustaining.
- Serve grants are revoked too.
- `isLeft` prevents a second action after a leave frame.

**Capture and convergence.** Every followed roster bee is captured into a local snapshot
(`makeCaptureScheduler`, `src/shared/spaces/peer-bee.js`), because a starved follow's range download
never completes. Captures are refcounted across spaces. Replicas converge once the leaver's
`member/<S>` reaches them, from anyone. One gap remains (§14): while the leaver is offline and its
record has reached no one we connect to, the departed member stays in the roster.

## 7. Folder Sharing (Owned & Foreign Folders)

### 7.1 Concepts

A share is two things. One is a record in the owner's profile bee at `share/<spaceId>/<shareId>`
(`src/shared/shares/shares.js`): id, immutable `name`, `displayName?`, owner, `contentMode`, catalog
key. The other is a `file/<shareId>/<relPath>` section of the owner's replicated catalog (§3.7). No
bytes go into any drive (§7.6). Loose files are the `LOOSE_SHARE_ID` section of the same catalog.

| Term | Meaning |
|---|---|
| **Owned folder / owned mount** | The owner's local `mountPath` for a share. A watcher in the worker keeps the catalog in step with it. Persisted locally at `owned-folder-mount/<spaceId>/<shareId>` (`src/shared/folders/mount-store.js`) |
| **Foreign folder / mirror** | A consumer's local path that receives a read-only, continuously materialized copy. Persisted at `foreign-folder-mount/<spaceId>/<shareId>` |
| **Drive path** | The consumer-side row key `/<name>/<relPath>` (`src/shared/shares/share-listing.js`). It keys download claims, pending transfers and reveal targets on every member, so **`name` is never rewritten**: a rename sets `displayName` |

Mount statuses and their transitions are documented in the header of
`src/shared/contract/statuses.js`. The owned tuple is the foreign one minus `idle`. An owned mount's
status is derived by `src/shared/contract/mount-precedence.js` from its `indexPaused` and
`lastError`; a mirror's status is assigned.

### 7.2 Publishing (owner side)

**One queue, many producers.** Mount, relocate, boot, the watcher, the catch-up, the periodic
reconcile and a loose-file add all only *enqueue*. `src/shared/folders/publish-service.js` executes,
and hands each item to the channel its share id selects: `folder`
(`src/shared/folders/owned-channel.js`) or `loose`
(`src/shared/transfer/overlay/loose-publish.js`). The rules:

- **An item is keyed by path (`shareId\0relPath`), never by hash.** At most one item per path is
  live. A second request folds into the queued item, or marks a running one for exactly one rerun,
  so a file is never read twice concurrently.
- **Queues are per space and the scheduler is fair across spaces.** The rules are in the header of
  `src/shared/folders/publish-scheduler.js`: bulk slots (`publishConcurrency`) go round-robin, no
  space holds every slot while another has work, and one express lane lets an interactive watcher
  event start while every bulk slot is held by a long hash. Within a space, retires go before
  publishes, and `publishOrder` (runtime config) orders the bulk work.
- **Bulk items write through one catalog batch per space**, so a consumer sees few atomic heads. An
  interactive item first flushes the batch and then writes direct, so a dropped-in file shows up at
  once and no staged op can land after it and undo it.
- **Every executor re-derives its precondition from current state.** It re-resolves the mount (a
  relocate makes enqueue-time paths stale). It refuses to act while the root is missing, because a
  vanished root makes the watcher emit one `unlink` per file. A retire confirms the file is gone
  **under exactly that name**, the folders above it included (`src/shared/folders/disk-presence.js`),
  because a following stat would call a case-only rename "present" forever. Absence from an older snapshot only makes a file
  a candidate for deletion. After a rename by letter case, a retire may share a folder listing at most half a second old, but
  only while the volume itself, asked for that file at that moment, spells the path in another case. Neither is enough alone:
  a listing misses a file that came back, and FAT echoes the spelling last looked up.

**Change detection is size+mtime and stat-only.** The content hash is published so mirrors can
verify against it; it does not drive owner-side detection. `DEFAULT_IGNORE`
(`src/shared/folders/path-keys.js`) excludes only OS litter and our own `*.mirall.part` files. The
rest of the folder publishes, repository and dependency directories included.

**Left-out entries are counted by the scan.** The entries a share leaves out (links, special
files, files it cannot read or name) are counted by the disk walk (`walk-disk.js`) and reported by
the pass (`owned-pass.js`), so their numbers change once per scan, never per file event.

**The pass cedes the worker's thread on a time budget.** The admission count, the disk walk (whose
`statSync` blocks), the diff and the hand-over to the lane are loops over every file. Each consults
a loop budget (`src/shared/core/loop-budget.js`, `loopYieldBudgetMs` in runtime config) and cedes
the event loop when it is spent, so the longest hold does not grow with the folder. The budget is
elapsed time, not a count, because one file costs about ten times as much on one system as on
another. A cede is a point where a pause or a stop can land, so each loop re-checks its abort signal
after one, and the pass admits nothing behind an abort: the diff is discarded before its first item
is enqueued, and a hand-over in slices (`beginFill` in `publish-scheduler.js`) stops at the slice it
had reached. Until that fill ends the share is not reported drained and the fill starts no item.

**Watcher gaps.** `src/shared/folders/echo-guard.js` drops events for paths the worker itself just
wrote, so our own downloads are not re-uploaded. macOS fsevents coalescing drops adds, so after the
watcher goes quiet a debounced catch-up diff runs (`src/shared/folders/owned-watcher.js`). It leaves
a file still being written to `awaitWriteFinish`, and re-arms with backoff while it deferred
anything. A periodic stat-only reconcile (6 h, `src/worker/mounts-runtime.js`) heals sleep and
dropped events. Every `deepReconcileEvery`-th pass content-hashes everything, to catch an in-place
rewrite that kept size+mtime. **Relocate** always runs deep, so that a moved tree (identical
content, new mtimes) re-uploads nothing.

**Delete** stops the watcher and the reconcile, deletes the mount record, and tombstones the share
record. Consumers act on that tombstone, and it cascades to every mirror. The two writes go to
different bees, so an `owned-delete` durable intent brackets them
(`src/shared/folders/folder-intents.js`, §2). The per-file catalog entries are **not** tombstoned.
The overlay needs only the share tombstone, but the deleted share's metadata stays in the owner's
catalog for the life of the space (§14).

### 7.3 Mirroring (consumer side)

The mirror loop (`src/shared/folders/mirror-pass.js`) ticks every 30 s and again when the owner's
catalog appends. It fetches changed entries by hash through the overlay (§7.6). A converged tick
skips the walk while the owner's catalog version is unchanged. That version cannot see a **local**
edit, so the worker also watches every enabled mirror (`src/shared/folders/mirror-watcher.js`) and
requests a walk for anything but the mirror's own landings. The walk keeps a foreign edit as a
`(conflicted copy)` sibling and restores the owner's bytes. `startForeignLoop` / `stopForeignLoop`
(`src/shared/folders/foreign-verbs.js`) are the only verbs that make a mirror live or not live.

**Ownership of paths.** A mirror may delete only paths in `syncedPaths`, the set of paths it
delivered, so a user's pre-existing file is never removed. On a name collision the user's file gets
a sibling. A path is claimed before its bytes land. The record is written through a read-merge
patch, so it cannot clobber a concurrent pause or resurrect an unmounted record.
When the owner changes only the spelling of a path (letter case, accent encoding), a disk that folds
the two holds one file under both, and deleting the old path would remove the new one. So before the
walk, on a complete listing, the claim and its landing record move to the new path and the file is
renamed in place (`src/shared/folders/mirror-case-rename.js`).

**Deletion safety** (`shouldHonorDeletions`, `src/shared/folders/path-keys.js`). Owner-side
deletions are honoured only when all three of these hold:

- the owner is online, so the listing is live and not a replica snapshot;
- the listing is non-empty, because an empty listing is a replication gap;
- the listing was read to completion, because a drain that timed out returns a partial list that
  looks exactly like a deletion, and the risk grows with the folder's size.

Past those gates a magnitude cap applies. Up to `minMirrorDeletions` deletions pass. Above that, a
pass may remove at most `maxMirrorDeletionRatio` of what the mirror owns, and ties keep the files.

A failed file retries under a per-(path, hash) attempt budget
(`src/shared/folders/mirror-budgets.js`). The budget is bounded rather than a permanent block, so a
second healthy holder still gets its turn. Unmount stops the loop and removes the record. It
tombstones the mirror row but leaves the files on disk.

### 7.4 Mount validation

`src/shared/folders/mount-validate.js` checks every mount path, owned or foreign. It **refuses**:

- system roots, and anything inside a per-user root the OS, a shell or a login manager runs from
  (`~/Library`, `/Applications`, `AppData`, Start Menu, `$XDG_CONFIG_HOME`, every dot-directory
  under home);
- the app's storage dir, personal roots (home, Desktop…), cloud-sync roots (a provider's root folder
  as a whole path segment, the Windows OneDrive variables, and macOS `~/Library/Mobile Documents` and
  `~/Library/CloudStorage`), Windows reserved names, and non-writable paths;
- an overlap with **any** existing mount, except two owned folders at the exact same path;
- nesting with **any** folder a download goes to next (each space's, the one new spaces start in,
  and every folder a pending row still lands in), in either direction. A folder that only holds
  finished copies may be shared. Downloads inside an owned folder would be
  republished, and mirrors mixed with downloads are indistinguishable. The download-folder validator
  runs the reverse check.

It also returns non-blocking advisories: macOS TCC-gated folders, and possibly removable Windows
drives. The path math (`src/shared/folders/path-keys.js`) is pure and has no `bare-*` imports, so it
unit-tests under Node.

### 7.5 Mount lifecycle & the probe loop

`MountsRuntime` (`src/worker/mounts-runtime.js`, §2 boot step 9) resumes both mount kinds from
`mounts-meta` and arms a 60 s probe over every mount path and every download folder the Download-to
menu offers. A missing path flips
the share to `mount-point-gone` and stops its watcher or loop. A returning path restarts it. A
returning *owned* path goes back to `scanning` (a paused index stays paused), and the scan's
outcome, not the probe, writes the next status.

The probe acts on **transitions**, against a baseline reconciled with the durable record. A record
reading `mount-point-gone` over a path that is back counts as an edge, whoever wrote it, and that is
what makes "source missing" clearable. `owned-folder:list-all` stamps a live `mountPointMissing`
that the renderer ranks first, so the strip *appears* off any read, but clearing it needs a
mount-status poke. Every writer that notices an absent root records it through
`handleOwnedMountGone`.

### 7.6 Content backend (`overlay`)

All shares move bytes through `src/shared/transfer/overlay/`. The canonical bytes are the
user's **real file on disk**, never a Hyperdrive blob store.

- **Publish** streams the file once and computes the whole-file hash and the content-addressed chunk
  map in the same pass. Its metadata goes into the SCK-encrypted catalog (§3.7).
- **Fetch** requests a file *by content hash* from any online holder over the `hyper-overlay/v2`
  Protomux channel, and verifies chunks against the chunk map as they arrive. The file lands as a
  visible `<name>.mirall.part` and is atomically renamed, so observers see only a missing or a
  complete file. Serving passes the §16 authorization gates, and **a denial looks the same as "I
  don't hold it"**.
- **Serve order**: a holder runs one peer's chunk requests one at a time, in the order they
  arrived, and every chunk waits for a backpressured stream to drain before it is sent
  (`engine/protocol/serve-session.js`). The receiver's whole-file hash advances only in chunk
  order, so a chunk served out of turn leaves everything after it to be read back and hashed once
  the last byte is in, while the download still holds its fetch slot.
- **Finalize**: whatever the hash has not covered when the last byte arrives is read back and
  hashed before the rename. A backlog worth seeing (32 MiB or more) reports as verifying progress
  through the fetch's `onVerify`, so the row reads "Verifying…" rather than standing at 100%.
- **Resume**: an app-private receive journal (chunk bitmap + streaming-hash snapshot, in
  `journals/`) lets an interrupted download continue without re-verifying from scratch.
- **Fault contract**: `fetchFile` rejects with the original error iff it carries a non-empty
  string code that is not a transient write code (`engine/local-faults.js`); it resolves `null`
  iff no holder answered or the fetch ended on an uncoded peer/transport outcome; otherwise it
  resolves the result.
- **One vendor call**: the download engine and the mirror both ask `fetchFile` through `callVendor`
  (`src/shared/transfer/overlay/fetch-run.js`), inside the fetch slot `runGatedFetch` holds. It
  never throws: it returns `{ res, err, attempted, diag }`, with the rejection itself as `err`. The
  diag comes back open and each producer closes it with its own verdict.

`isServableShare(share)` (`src/shared/transfer/content-mode.js`) is true for `contentMode ===
'overlay'` only. A share in any other mode (absent, the `eager`/`deferred` modes older releases wrote,
or an unknown one) renders as unavailable and is never routed; `test/unit/content-mode.test.js` locks
this.

**Downloads.** Every consumer download runs on one engine
(`src/shared/transfer/overlay/overlay-download.js`) through one wrapper
(`src/shared/transfer/overlay/share-downloads.js`). A loose file is the `LOOSE_SHARE_ID` share of
its owner, a descriptor built from the member record at call time
(`src/shared/transfer/overlay/download-job.js`, `looseShareFor`) and never stored. Per kind: the
loose audit observer and offline-intent row; the folder mirrored-share refusal, the mirror's append
trigger and the catalog key on the pending row. Cancel All (`listing-cancel.js`) answers once the
listing's rows are deleted, in one write; the partials and the per-file events follow the answer.

**Channel versioning.** The channel handshake announces `{version, capabilities}`. A peer that sends
nothing is version 1 with no capabilities, so a capability-gated behaviour is simply off against it.
The decoder must be **total**: any channel dying takes the whole socket, and the channel id is
public, so a decoder that could throw gives any swarm peer a one-frame socket kill. Raise
`MIN_VERSION` (`src/shared/transfer/overlay/engine/wire/slots.js`) only in the change that
drops a message slot or changes a codec. A peer below it loses only its content channel. The control
channel (`mirall/handshake`, or `mirall/content-hello` with the separate content plane) and
Corestore replication stay up. New wire messages are appended last, so older peers ignore them.
Retiring a slot is neither: it keeps its position with no codec and no handler, which changes no
byte a released peer sends or receives (slots 0, 1, 2 and 6–10 are retired).

**Engine boundary.** The serve/fetch engine in `engine/` is Mirall's own fork of `hyper-overlay`
0.2.9 and tracks no upstream; `src/shared/transfer/overlay/engine/PROVENANCE.md` records its
origin and license. It imports npm packages and its own files only. Mirall policy (authorization,
catalogs, lifecycle, limiters, caches) stays outside it and is **injected** from
`src/shared/transfer/overlay/overlay-instance.js`. Its wire contract with released peers —
message slots 0–14 in order, each kept codec byte-for-byte — is Mirall's to keep, not upstream's.

The engine's folders, each sibling owning its own state and its root holding only the wiring:
`wire/` (the slot table, codecs and chunk-list paging), `protocol/` (the channel and its peers,
serve grants, the serve loop, serve fds, transport probes, the fetch registry), `scheduler/` (one
fetch's chunk state, liveness watchdog, map admission, assignment), `transfer/` (receives, the
resume journal, prepare, serve reads, fd accounting) and `store/` (the chunk-map index and its paged
values). `overlay-v2.js` is the facade the wrapper builds. App code enters only through an
allowlisted module (`test/invariants/engine-boundaries.test.js`); journals go through
`overlay-journals.js`.

**The prepare pass hashes on two threads** (`transfer/hash-threads.js`, entry `hash-thread.js`,
pass `prepare-threaded.js`). Preparing a file is bound by hashing, not by the drive, so for a file
of at least one read block the worker thread only reads and finds the chunk boundaries; one thread
(`mirall-content`) computes the content hash and one (`mirall-chunks`) the chunk hashes.

**A received file is checked on a thread of its own** (`transfer/receive-thread.js`, the `receive`
role of `hash-thread.js`), for files of at least one read block, on the platforms in
`RECEIVE_THREAD_PLATFORMS` (`overlay-instance.js`).
- **What moves is the hashing only.** The chunk hash and the content hash are computed on the
  thread; comparing the result with the expected hash and length, the write, the received set, the
  journal and all scheduling stay on the worker thread. A chunk is written and counted only after
  its hash has matched, and until then it stays in flight to the holder that sent it.
- **The thread keeps no state.** The content hash travels to it as a snapshot and comes back
  advanced, so the worker thread always holds a hash it can continue alone and the journal's format
  is unchanged. If the thread cannot start or stops, the chunks waiting in shared memory are hashed
  on the worker thread and the receive goes on; it never fails or refetches because of the thread.
- **Memory is a fixed 16 MB arena.** A chunk is copied into it once; a chunk that finds no room is
  checked on the worker thread and never waits. At most three quarters hold verified chunks for the
  content hash, so room is left for chunks still to be checked.
- **One request is in the channel at a time, content-hash steps first.** A channel closes only once
  everything written to it was read, so nothing may queue behind a thread that stopped reading;
  and a content-hash step frees the room the waiting chunks need.
- **A platform joins the set on its own evidence:** `test/integration/receive-thread.test.js`
  passing there, and `scripts/bench-receive-thread.mjs` showing less worker-thread time per
  gigabyte there.
- **Decryption stays on the worker thread.** It runs in `@hyperswarm/secret-stream`'s handler as
  each frame arrives. Moving it off needs a hook upstream in that library; the app never patches,
  forks or copies the stream to get one.

- **Two threads, no setting.** The content hash has to pass over the file in order and so fills one
  thread; a second chunk-hash thread measured no gain. Going faster needs a hash that can be
  computed in pieces, which would change every file's identity.
- **Same result, proven per platform.** The boundary search is the same function over the same
  bytes; `test/integration/prepare-hash-threads.test.js` compares both passes for every tier.
  `HASH_THREAD_PLATFORMS` (`overlay-instance.js`) lists where the threads are on: a platform joins
  after that test and `scripts/bench-prepare-threads.mjs` have passed on it.
- **Bounded memory.** Blocks live in a fixed set of shared slots, each a read block plus 4 MiB for
  the uncut remainder of the block before it: 4 slots of 12 MiB (48 MiB), or 3 of 8 MiB (24 MiB) on
  a host under the low-memory threshold. They are allocated with the first large file and kept, as
  are the threads: starting them costs tens of milliseconds, too much to pay per file.
- **Never the reason a share fails.** If the threads cannot start or one stops mid-file, the file
  is prepared from its start on the worker thread and a warning is logged; after three starts the
  threads are not tried again in that worker. Known limitation: a thread that crashes outright
  (an uncaught error, or a module it cannot load) ends the worker process, which Bare does not let
  the worker thread intercept; the supervisor then respawns the worker.
- **Cancel reaches the threads through shared memory**, not the message queue, so blocks already
  queued for a cancelled file are skipped rather than hashed.

**Bandwidth caps** (`src/shared/transfer/bandwidth-limiter.js`; its header has the mechanics):

- Caps govern the **content plane only**. Throttling replication, handshakes or DHT traffic would
  starve convergence (`test/flow/content-plane-hol.test.js`).
- A corrupt cap, or a getter that throws, fails **open** (unlimited).
- A cap is stored in KB/s and a KB is **1,000 bytes**, as in every size and speed the app shows
  (`format/bytes.js`), so a download held at "5 MB/s" reads 5 MB/s on the speed chart. Settings
  version 1 counted in units of 1,024: reading settings older than version 2 (a `settings.json`, an
  imported `config.json`, a restored backup, which carries the version) renames its three presets
  once (`settings-rules.js`); a typed limit keeps its number.
- Each consumer holds its own `stream()` handle.
- Fairness is measured in bytes, not turns, because chunk sizes differ up to 64× across tiers.
- Upload is charged before each send: a `take()` of 0 means don't send, and the serve grant is
  re-checked after the wait.
- Download is paced by pacing chunk requests.

**Liveness.** The downloader's 30 s no-progress watchdog runs only while something is outstanding
with that peer. It is extended in two ways, both bounded by 30 min since the last *verified*
progress:

- a holder parked on its own upload cap sends **keep-alive** frames;
- the watchdog asks the transport whether bytes are still arriving (udx packets, because one 4 MB
  chunk is a single secret-stream frame).

Decoded chunk maps are cached on the serve side (`src/shared/transfer/chunk-map-cache.js`). A write
invalidates the entry, and a fence stops an in-flight decode from caching a stale value.

---

## 8. IPC Protocol

### Renderer ↔ Main (`window.bridge`)

`src/preload/preload.js` is the renderer's entire native surface, and the list of methods lives
there. The rules:

- Only `pkg`, `isDev`, `getLocale` and `getConfig` are synchronous. Each is read once at first
  render, where a promise would paint the wrong locale or theme first. Every new method is async.
- Every subscription returns its own unsubscribe.
- `startWorker` / `restartWorker` accept only the specifiers in the worker-entrypoint allowlist, and
  main enforces the same list.
- **Main is the sole writer of `config.json`, the worker of `settings.json`.** The renderer caches
  main's snapshot (`src/renderer/platform/config-client.ts`) and reads the worker's settings through
  `settings:get` (`hooks/useSettings.ts`), which every write (`settings:set-bandwidth`,
  `settings:set-download-folder`, `network:set-relay`, a restore) pokes through the `settings`
  reconcile scope. The event carries no values: a client told to read again cannot hold a stale one,
  and a new client reads at start. `test/invariants/settings-writers-notify.test.js` lists every
  writer with the event it emits.
  A relay change writes the member seed to main's vault first (`relay:set`), then the slot to the
  worker.
- `showInFolder({ host, path, exists })` is an authorization check (`src/main/notifications.js`).
  `host: 'client'` is the client's own; `host: 'daemon'` is admitted only while the worker the
  calling window claimed is one this process spawned or attached to after its owner check
  (`workerIsLocal(senderId)`); anything else is
  refused with `REVEAL_REFUSED`. The path is resolved *before* the containment test and must lie
  under the home dir or a root the worker published. What is on disk is main's own stat, never the
  caller's `exists`: a path that is there is shown, a path that is not is shown by its folder if that
  is a directory, and the path checked is the one the shell receives. The gate only ever shows
  (`showItemInFolder`), never opens. The worker's three reveal requests answer a `RevealTarget` and
  open nothing; `src/renderer/platform/reveal-client.js` carries the answer to this gate.

### Renderer ↔ Worker (NDJSON)

Newline-delimited JSON over each window's own connection to the worker's socket, which main
bridges without reading. The vocabulary is the contract:

| File | Owns |
|---|---|
| `src/shared/contract/requests.js` | Every request row: name, `kind` (`query` = read-only, retry-safe; `command` = may mutate), `args` (drives the router's validator), and optional `deadlineMs` |
| `src/shared/contract/responses.ts` | The response type per request |
| `src/shared/contract/events.js` | Every event name, `TARGETED_EVENTS`, `isEphemeralEvent` |
| `src/shared/contract/ipc-frames.js` | The non-request frames: `hello`/`hello-ack`, `bootstrap`, `response`, `cancel`, `keepalive`/`keepalive-ack`, `CLIENT_KINDS`, `TRUST`, and `IPC_PROTOCOL_VERSION` (the wire's own version, bumped by hand in the change that alters a frame) |
| `cli/contract/operations.json` | The same vocabulary as one generated file for clients that are not JavaScript: the protocol's version range, the frames, the run record, every error code and every request with its arguments, `kind` and `hostOnly`. Written by `scripts/contract/export-operations.mjs`; a test fails when it is stale |

The worker assigns each connection its **actor** when it accepts the `hello` and states it in the
`hello-ack`; a client never sends one, since a field the client fills in can be forged by any
script. A connection over the local socket, admitted by the kernel's check of who connects, gets
the empty actor: the person at this computer. A request row marked `hostOnly` is served to the host
alone, and a test holds the mark equal to the handlers' `requireHost` guards.

The rules for adding to the contract:

- **A field is required unless the handler defines what its absence means** (see the `requests.js`
  header).
- `kind` decides deadline enforcement (`src/shared/contract/request-deadlines.js`). A query's worker
  deadline (default 30 s) *aborts*. A command's deadline only *warns*, because aborting mid-write
  makes the half-states that durable intents exist to prevent. `deadlineMs: 0` means deliberately
  unbounded, for uploads, previews, exports, `share:read-file` and the two batch downloads
  (`share:read-files`, `files:download-many`), which write one pending row per file before they
  answer with per-file counts (`BatchDownloadResult`). The four download requests take an optional
  `destDir`; their results carry `folderChanged: true` when that folder became the space's, which is
  how a batch knows the move it reports is real. An array argument is bounded by `minItems`,
  `maxItems` and `itemMax` the way a string is by `max`; a batch that names its files takes at most
  `BATCH_MAX_ITEMS`, which is bounded by the frame it travels in and is not the folder ceiling. A
  download by selection rule (`share:read-selection`) names nothing and takes up to a whole folder
  (`SHARE_FILE_CEILING`). A batch starts its files one after the other, so its request is answered
  only once the last one has started. Until then the batch is known two ways: the worker names a
  selection's files to the caller alone before the first start (`event:download-batch-progress`),
  and `share:list-under-way` counts the files not handed to the engine yet (`notStarted`) beside
  the rows. `files:cancel-downloads` cancels one listing's downloads in the worker, a folder
  share's or (under `LOOSE_SHARE_ID`) a space's loose files: it stops the batches still starting
  files as well as the downloads the engine holds, which the caller's rows cannot name. A batch
  stopped that way answers `cancelled: true`. The renderer's own give-up
  timeout (`src/renderer/ipc/ipc.ts`) is a separate bound. A caller that gives up sends `cancel`,
  which is a control frame so it is not queued behind the request it cancels.
- `test/unit/event-taxonomy.test.js` checks that the emit sites, the renderer subscriptions and
  `events.js` name the same set of events.

**Connection and replay.** A client sends `hello` (wire version, kind, cursor) and nothing else is
honoured until `hello-ack`; a window says `electron-window`. Only the spawn pipe may send
`bootstrap`, and main-request frames go to it alone. A version outside `IPC_PROTOCOL_MIN_SUPPORTED` is refused
(`src/shared/contract/hello.js`). Each event carries a `seq` within a per-process `epoch`
(`src/shared/contract/event-cursor.js`). A reconnecting client resumes through `events:resume`, or
learns it must resync, and `event:worker-ready { epoch, head }` tells a client where the stream
stands. Ephemeral events (`event:decoration`, `event:awareness`, `*-progress`) are numbered but
never replayed. Targeted events (the preview progress events) go only to the client whose operation
they belong to.

**Event semantics.**

- **State pokes are not status.** Named `*-updated` / mount-status pokes are mapped to a `Scope` by
  `POKE_SCOPE` (`src/shared/core/ipc-events.js`) and fanned out as `event:reconcile { scope }`, a
  coalesced, level-triggered hint to refetch (§4.7). Both mount-status events map to the *shares*
  scope.
- **Every file listing is one `share-files` scope.** `event:share-files-updated { spaceId, shareId }`
  re-derives one listing (the loose list is `LOOSE_SHARE_ID`); `event:files-updated { spaceId }` is
  the space-wide wildcard (presence, roster, a peer's profile-bee append, download root, a listing
  deficit).
- **A folder listing can be followed.** `share:changes { since }` answers what changed in one
  share's listing since the token an earlier answer gave: the changed rows, the folder rows above
  them, and the folders to read again because a file or subfolder came or went
  (`shares/share-listing.js`, `shares/listing-journal.js`). The hint stays the trigger and the
  answer is built from the state at the time of asking, so a lost hint still costs only latency.
  `event:share-files-updated` says where its change is recorded with `cause`: `catalog` (the
  owner's catalog) or `transfer` (this device's transfers and download records), both of which the
  back end follows. An event without `cause`, and every `event:files-updated`, may have changed
  anything a listing shows: the next answer is `unknown` and the reader reads its pages again.
  `test/invariants/listing-change-cause.test.js` makes a new emit site choose. More than 200
  changed files answer `many`, the numbers alone.
- `event:decoration` is the **one** per-file progress channel, used for download and for owner-side
  publish/prepare (`phase`). Folder rows key by `shareDecoKey`
  (`src/shared/contract/decoration-key.js`) and loose rows by drive path. An entry is cleared only
  by a terminal `done`.
- `event:awareness` ("who is downloading from me") is TTL soft-state. It is never persisted and
  never a status source.
- `event:transfer-rate { down, up, mirror }` is the device's transfer rate in bytes per second, sent
  once a second while bytes move and once more when they stop. It is not replayed. Download counts
  every byte fetched, a mirrored folder's included (`mirror` says one is fetching); upload counts
  every byte served. The counters sit at the two points all traffic passes: the fetch instruments
  both producers share (`overlay/fetch-run.js`) and the overlay's chunk-serve hook.
- `event:transfer-*` are notification signals. Status is always re-derived from `files:list` /
  `share:list-files`, and `transfer-paused.reason` is toast wording only.
- `event:activity` pushes a row of a `NOTIFIABLE_KINDS` kind (`src/shared/contract/audit-kinds.js`)
  as it is recorded, even while the log is off, rate-limited or failed to start; desktop notifications are raised from it,
  never from the log. `event:recipients-updated` pokes the `recipients` scope.
- **The app-wide transfer list re-derives on two scopes.** A download's status change is already
  announced on its space's `share-files` scope, so `transfers:list` listens to that scope in every
  space; `event:transfers-updated` pokes the `transfers` scope when a file starts or stops being
  served, which nothing else announces. A downloader joining a file that is already served changes
  no row and pokes nothing.

**Request semantics a caller would not guess.**

- `space:members` is the only payload that carries avatars; `spaces:list` rosters are slim.
- `network:reconnect` ends the live connections, because a connected peer is never re-dialled.
- A partial `audit:list` page with a non-null cursor is normal, because the scan is budgeted.
- `audit:check-file { checkId, filePath }` hashes one local file and walks the whole log once
  (`deadlineMs: 0`, cancelled with `audit:cancel-check`). Only rows that proved their bytes are
  receipts: `serve.completed`, whose target is the content hash, and a completed download, which
  carries it as `subject.contentHash`. The SHA-256 fingerprint it returns is computed from the
  picked file on every check and stored nowhere. Known limits: a mirrored folder writes no row per
  file, and downloads recorded before the hash was added carry none, so neither can be checked.
- `shutdown` is host-only and is answered before teardown begins.
- `transfers:list` is built from the download engine's pending rows and the serve ledger, never
  from `event:decoration`: a mirrored folder's fetches ride the same decoration channel and are not
  transfers the user asked for. A mirrored folder's per-file fetches, and a row still waiting for
  its owner to hash the file, are left out; instead each mirrored folder that is not complete here
  is one row, whose state is read from its mount record, its published sync state and its owner's
  presence, never from a walk of its catalog, because the list is read on every screen. The
  folder's numbers (files and bytes still to fetch) are not carried in `transfers:list`: the row
  reads them itself, at most one read every two seconds, so screens that only count transfers pay
  nothing for them. A finished transfer has no pending row and leaves the list; it is found in the
  Activity Log. The window asks with a `limit`, the rows per status and space, because tens of
  thousands of files can wait at once; `downloadCounts` always counts them all, and every figure the
  window shows is read from it. `transfers:pause-all` marks every download that is moving or would start by itself,
  including one held by an offline owner and the files a batch has not started yet, and pauses every
  mirrored folder that is syncing or waiting; `transfers:resume-all` resumes interrupted downloads and paused folders. Serves are
  never paused from here.
- `transfers:rates { window }` returns the rate history for `5m`, `1h` or `today`. The history is
  kept in memory by the `TransferMeter` subsystem and starts empty with the app: nothing about
  transfer rates is written to disk.
- `identity:unlock { kek, relaySeed? }` is host-only and served by a worker that is waiting for its
  key or locked: it boots the data layer before it answers (`deadlineMs: 0`). Main sends it after
  every spawn, and again on the locked screen's "Try again". Once the identity is
  open it is refused with `NOT_AUTHORIZED`. Neither key is logged or echoed, and the
  router logs an unparseable frame by its length only.
- The `event:*-fs-event` request rows are served only by a worker whose file watchers the
  `testFileWatchersOff` lever turned off: they are how a test delivers its own file events. In a
  product run no client can deliver one, and main sends none (§2, *File watchers*).

### React integration (`src/renderer/store/`)

There are two stores. Each is plain JS with an injected transport, so it tests under brittle-node,
and each is bound to React through `useSyncExternalStore` rather than a `useState` mirror, which
could disagree with the store.

- **`query-store.js`** (the worker contract, via
  `useQuery(type, params, scopes, { enabled, coalesceMs, passive })`). It has one entry per
  `[type, sorted params]` and owns fetching, dedup, caching and scope invalidation. An invalidation
  keeps the cached value and refetches only subscribed entries. For an entry nobody watches it
  bumps `seq` and aborts the read in flight (`cancel`). A watched entry's read in flight is let
  land and is then read again, so an entry never has two reads out: hints come faster than a read
  answers while a folder downloads (one per file), and a read given up at each hint would show
  nothing until they stop, and leave the worker a read to finish for every hint. The store does **not** interpret responses. The never-blank merge and the
  terminal-vs-transient error policy are per-view decisions and stay in the hooks. `enabled: false`
  means the ids are not ready: the hook neither fetches nor subscribes. `passive: true` subscribes
  without fetching, for an entry another always-mounted reader keeps fresh — `downloads:roots-status`
  is fetched by `DownloadFolderToastBridge` (which also owns the failed-download counter) and Storage
  settings, and every Download-to surface reads it passively. An entry keeps the scopes it was first
  registered with.
- **`main-store.js`** (Electron main facts, catalogued in `main-queries.js`, via `useMainQuery`). It
  is deliberately separate. `useQuery` is typed to the worker's `RequestName`, and a main fact
  changes only when this app writes it or main pushes it, neither of which is a reconcile hint. It
  has no abort (`invoke` cannot cancel) but keeps `seq`, because a write or a push can land
  mid-read.

The per-hook contract lives in `src/renderer/hooks/README.md`: `loading` means *cold*, hooks
re-derive through scopes rather than event subscriptions, and props given to memoized rows must be
identity-stable. Every hook that does not use the store says why in its header.

### Developer console

`src/renderer/platform/dev-console.ts` installs `window.mirall` in **every build, production
included**. It offers read-only worker diagnostics plus `verbose()`, which flips worker and main
logging live, and `update()` / `version()` / `identity()` over the bridge. `mirall.help()` lists the
commands.

### The command line (`cli/`)

`mirall` is a second client of the same socket, a Rust program with blocking I/O and no runtime of
its own, so it starts in a few milliseconds. It does what the app does by sending the same
requests, and starts no back end: with none running it says so and exits.

- **One contract, two languages.** `cli/build.rs` generates a constant per request from
  `operations.json`, and the app's own tests and the command's both replay the frames recorded in
  `cli/contract/frames.json`. A request can therefore not be sent with an argument the worker
  would refuse. `cli/src/testing.rs` holds two further rules: every command has a recorded example
  in `cli/examples/` (what the worker answered, and the exact result and text made of it), and
  every request is either sent by a command or listed there as the app's own, with the reason.
- **Finding the back end** is the app's own discovery: the run record beside the data, a socket
  only this user can reach, and a `hello` whose answer names the same data folder. The four ways it
  cannot serve each have an exit code of their own (3 not running, 4 not answering, 5 another
  version, 6 locked), since scripts test them; 7 is a connection Windows refused. A protocol
  version outside the command's range is refused, another app version inside it only warned
  about: a copied binary (Linux) or a back end started before an update makes that difference
  ordinary.
- **Output is a promise.** Results go to standard output and everything else to standard error;
  `--json` prints one object with `actor` (the empty one for the local user, `null` when no
  back end assigned one) and either `result` or `error`. A command's `result` is
  its own shape, never the worker's answer passed through, and only ever gains fields. Text is
  English only, because scripts match on it. The command carries its own sentence for every error
  code, and a test fails when one has none.
- **Secrets never ride in arguments.** A backup passphrase and a private relay invite are read
  from a prompt that does not echo, or from standard input when asked; an argument would end in
  the shell's history and in the process list. Invite and activation codes are made to be passed
  on and may be arguments.
- **The login service.** The command installs, starts and stops the same service the switch in
  settings does, through the system's own tools. It works out no path: at each start the app
  leaves the definition this build would install in `service-definition.json` beside the data
  (`leaveServiceDefinition` in `src/main/backend-service.js`), and the command installs that text.
  Without the file it says to open Mirall once. `mirall service on` refuses while a back end the
  service does not run is there: only the app can hand its own over. `mirall service off` asks
  whichever back end serves the profile to remove the stored key, and shuts down only the
  service's. It has no key to show, so the key stays, and the command says so, unless the app handed
  that back end its key: the stored one may be the only one that opens the identity. `mirall service stop` holds the service off as
  "Stop Sharing and Quit" does.
- **Where it ships.** The packager builds it for the target and stages it before signing
  (`placeCommandLine` in `forge.config.js`): `Contents/Helpers/mirall` on macOS,
  `resources/cli/mirall[.exe]` elsewhere. Not beside the app's own executable, which is named
  `Mirall`: on a disk that ignores case the two would be one file. Linux builds are static, since
  the binary is copied out of the AppImage.
- **Putting it on the PATH** is Settings → Advanced (`src/main/command-line-install.js`), one
  way per system: a link in `/usr/local/bin` on macOS, which follows every update; a copy in
  `~/.local/bin` on Linux, refreshed at start, because an AppImage's files sit in a mount that
  moves; on Windows the package's own execution alias, which the user switches in Windows'
  settings. A `mirall` that is no Mirall command is never replaced, and another Mirall install's
  only after the person agreed.

**Known limitations.** Updates stay with the app: the updater lives in Electron main, so the
command cannot update Mirall or say that an update waits. The key reaches the back end from the
app only, so a locked back end is unlocked by opening Mirall. The command talks to this computer
and this user's Mirall; remote targets are not built.

---

## 9. Update System

OTA runs on `pear-runtime`'s updater (`pear-runtime-updater`), wrapped by `src/main/updater.js`. It
watches the release channel's Hyperdrive, named by `package.json#upgrade`. The source tree has no
`upgrade` key; the release build bakes it in (→ `build-process.md`). OTA is **off** when the key is
absent, under `--no-updates`, and on a `.deb` install, which updates through the package manager
(`src/main/install-kind.js`). The runtime is constructed lazily, because building it opens drives
and joins a swarm.

The packaged binary carries Electron fuses (no run-as-Node, no `NODE_OPTIONS`, no `--inspect`,
asar-only with integrity validation on macOS/Windows). OTA swaps the whole bundle, so the fuse wire
and the asar hash travel together.

When the drive's `/package.json` version is greater than the running one, the updater mirrors this
platform's bundle into `pear-runtime/next/<length>.<fork>` and emits `updating` and then `updated`.
At an *equal* version it only prefetches. The installed build must therefore equal the staged drive
version, or the banner loops on every launch (→ `build-process.md`).

**Update mode.** The user picks how much of that runs alone (Settings → General, `updates.mode` in
`config.json`, vocabulary `UPDATE_MODE` in `contract/update-status.js`): `automatic` (the default,
everything above) or `notify`. There is no mode that stops looking: a user can decline a version,
but the app always learns that one exists, because only the latest release is supported.
`src/main/update-policy.js` decides and `src/main/update-mode.js` carries the answer to the two
points in `updater.js` that act on it:

- **Before each pass**, as the updater's `skipUpdate` hook. In `notify` the hook reads the drive
  head's `/package.json` and stops the pass, so a newer version is reported as `available` and
  none of its blocks are fetched. Only the version the user approved (`pear:installUpdate`) gets
  through. The approval is held in memory: after a restart the version is offered again.
- **Before each apply** (the quit sequence, and the Windows/Linux pre-stage). An update that finished
  downloading under `automatic` does not install once the mode changed, unless that version is
  approved; the updater cannot cancel a mirror already running, so a download in flight finishes
  and waits (`held`). One already applied in place on Windows or Linux stays applied.

Stopping the pass also skips the same-version prefetch, so in `notify` an approved update downloads
whole instead of only the blocks that changed: nothing is fetched that the user did not ask for.

The mode has its own config group because main rewrites `general` whole from the record `prefs.js`
keeps in memory. It is not part of a backup: it is a choice for this device, like the login item.

**Previewing it in a development run.** A source build has no update drive, so
`MIRALL_UPDATE_PREVIEW=<version> npm start` builds a stand-in updater (`src/main/update-preview.js`)
that offers that version through the same mode control, policy and status. A check finds it, a
download takes a few seconds and "installing" changes nothing on disk. A packaged build ignores the
variable like every other `MIRALL_*` lever.

**Status.** Main owns one update status (`src/main/update-status.js`, vocabulary in
`contract/update-status.js`): `idle | checking | downloading | ready | available | error | off`, plus
the staged or waiting version, the time of the last confirmed check, the off reason, whether a
relaunch can start the new build, whether quitting is what finishes the update, the update mode and whether the update in flight is `held`. The
renderer reads it once (`pear:updateStatus`) and follows `pear:event:update-status`, which main
sends to every window. A pass counts as a check only when the update drive had a peer:
the boot pass usually runs before any peer connects, so the first `peer-add` runs a pass of its own.
A background pass that reaches no peer changes nothing; a check the user started
(`pear:checkForUpdate`, which returns at once and waits up to 15 s for a peer) reports `error`
instead. `ready` and `available` survive later passes until a newer version starts downloading.

**Download progress.** While `downloading`, the status also carries `progress` (a whole percentage,
or null until the download is sized) and `waitingForPeers`. The fraction is the app's own count
(`src/main/update-progress.js`): the blocks this platform's files reference that are not on the
device when the download starts, against those that have arrived since. The updater's own
`download.progress` is not used, because it sizes only files stored behind a block map and stays 0
for any other, so it would depend on how a release was staged. The percentage stops at 99 — only
`ready` says the update is usable — and the status changes once per whole percent rather than on
every tick of the updater's 250 ms monitor, which sets the pace and supplies the peer count. About
shows it as a bar; the Profile row does not.

**Banner and About.** `src/renderer/platform/updates.ts` keeps the status and the banner's dismissal
(a different version, or one moving from `available` to `ready`, clears it). A staged update's
banner is passive ("applied on next start" plus Dismiss); a waiting one offers Update and Later.
Update (`pear:installUpdate`) opens About, where the download shows.
About shows the verdict, Check now, and — on macOS and an AppImage — Restart now (`app:relaunch`:
`app.relaunch()` then `app.quit()`, so the quit sequence still applies a macOS update first). An MSIX
relaunched from its old package folder can start the old version, so Windows offers no restart. It
offers Quit to Update instead (`app:quitToUpdate`: `app.quit()`), and the person opens Mirall again.

**Windows installs only once the old package has ended.** The system registers a pre-staged MSIX when
no process of the old package is left, the login service's back end included. So on Windows the
quit's update step holds the service (as "Stop Sharing and Quit" does) instead of stopping and
starting it: started again, it would run the old package and the update would never install. The
next start of the app resumes it and rewrites its definition first. Known limitation: after such a
quit, sharing stays off until Mirall is opened again, because the service's definition names the old
package folder, which the swap moves away.

**Apply — no user action** in `automatic` mode (otherwise once approved), with timing per platform:

| Platform | When | Why |
|---|---|---|
| Windows | Pre-staged the moment `updated` fires | `msix-manager.addPackage` takes seconds, and inside `before-quit` it races the relaunch and fails silently while the `.msix` is locked. `bundled: app.isPackaged` is passed explicitly, or the updater stays dormant (there is no app path on Windows) |
| Linux | Pre-staged on `updated` | So the staged AppImage does not wait for a clean quit |
| macOS | At quit only | A mid-session `fsx.swap` would let a later disk read mix new files with old in-memory code |

On every platform the quit sequence (`src/main/lifecycle.js`) promotes a staged-but-unapplied
bundle: `preventDefault()`, await the apply, re-`quit()`. It works this way because Electron does
not await async listeners.

`src/main/updater.js` wraps the library's `_update` and `applyUpdate`:

- `process.noAsar` is scoped to those calls. Electron would otherwise open the half-written
  `app.asar` in the mirror as an archive, and the flag cannot be set globally because our own
  requires need the shim.
- The staged AppImage is `chmod 0o755`'d before the swap, because `localdrive` sets the executable
  bit only when the drive entry carries it.
- Apply failures are recorded to `pear-runtime/last-apply-error.json` (`src/main/apply-error.js`)
  and cleared on the next success.

## 14. Known Limitations & Future Work

- **"On your device" counts follow the records, not the disk.** A folder's count and a selection's
  "already on your device" are read from this device's download records, so a folder of 50,000
  files opens without a look at each file. A file deleted outside Mirall keeps its record until its
  row is drawn, which checks the disk and drops the record. Until then the counts include it and
  the offer names too few files. The download checks the disk for every file and fetches all that
  are missing, so nothing is skipped.
- **Invite links gate reading, not knocking.** Anyone holding an unexpired, unrevoked code can join
  the topic and send join requests. Read access still requires approval (the SCK grant, §16).
- **A connected socket learns how many spaces we are in.** Each identity frame names its space by an
  unlinkable reference (§4.2), but it still carries the per-space participation id, loose-catalog
  key and creator root. The same fields sit in the profile bee, which replicates only to admitted
  sockets (§4.2). Those fields wait until the socket names the space, and only the count of
  `space-ref` frames remains.
- **Admission needs the approval from a member, not the joiner.** A joiner's socket replicates
  nothing until it is admitted, so a co-member whose copy of the approver's bee lacks the approval
  admits the joiner only once that bee reaches it from the approver or another admitted member.
  Serving the approver's bee to the joiner to read it back would hand member records to an
  unapproved peer.
- **Profiles are served per socket, not per space.** A space's catalogs go only to its members
  (§4.2), but a profile bee goes to every admitted socket, and it holds every space's `member/`,
  `share/` and catalog-key records. Separating those needs a per-space layout or encrypted fields,
  not a finer gate. A member on a release before per-space serving hands on every core it holds.
- **A removed member can be kept from learning it.** Its app acts only on a removal it finds in
  the owners' records (§6). A member that withholds those records, or a space without an owner
  that has more than 64 members, each of them an owner, leaves the removed app in the space with
  everyone refusing it. The same holds once every member it meets has used up its three loans
  without the check completing, until one of them restarts.
- **A removed member reads the owners' profiles a little longer.** Each loan that shows it its
  removal (§6) also shows what those owners wrote to their profiles since: names, pictures and
  membership records, never file lists or files. Three loans of 30 s per member bound it.
- **DHT nodes see topics.** Hyperswarm announces and looks up the raw topic as the DHT target, so
  the nodes storing that key observe it. The wire between peers never carries it (§4.2).
- **Some transfer faults wait for the user.** A checksum fault clears only when the owner
  republishes. Disk-full from a write-time ENOSPC always needs Retry. Permission, missing-folder and
  preflight disk-full faults clear themselves once the destination recovers (`faultCleared`,
  `src/shared/transfer/overlay/download-faults.js`).
- **Large folders are bounded by the admission gate, not by the window.** The folder screen reads
  a folder a page at a time (`share:list-folder`, `shares/share-listing.js`) and draws only the rows
  in view (`renderer/hooks/useFolderListing.ts`, `components/folder/FolderTree.tsx`); what it used
  to work out from the whole list, the worker answers. `maxFilesPerShare` refuses a folder above
  50,000 files at admission (`SHARE_FILE_CEILING`, `contract/limits.js`): the passes that cover
  every file of a folder (the walk, the publish pass, the presence sweep) are what bound it, and
  50,000 is the largest size at which they were measured to hold on macOS, Windows and Linux. A
  higher number needs that measurement repeated first; `test/integration/folder-ceiling.test.js`
  runs a folder of exactly the ceiling. `share:list-files` stays as the whole-share read, which
  the window no longer uses; it keeps its own cap of 5,000 rows (`LIST_FILES_CAP`) and reports
  `truncated` past it, because it builds every row it returns. The ceiling is checked when a
  folder is added, not as it grows.
  - **A page keeps the order the window has always shown:** subfolders first, then the files
    directly in the folder, both without regard to case and with digits read as numbers ("2" before
    "10"). The catalog holds names by character code, so that order has to be made: the names of a
    folder's files are read once, sorted and kept (`shares/folder-summary-cache.js`), and a page is
    a slice of them, asked for by offset, so the
    window can show any part of a folder without reading what comes before it. This is the one place where
    the back end's memory grows with a folder's files (its names, for the few folders being read),
    accepted so that paging changes no folder's order.
  - **A folder row's numbers come from a summary, one record per subfolder**
    (`shares/folder-summary.js`), built in one pass that keeps no rows. Memory grows with the
    number of subfolders, never of files. The filter is applied in that same pass, so a filtered
    folder's numbers describe its matches.
  - **A change costs what changed, not the folder.** The kept summary and names are brought from
    the version they describe to the live one by the difference between the two
    (`shares/catalog-diff.js`; for a member also the difference in its download records,
    `transfer/files.js`), each side read at one exact version, so the result is what a whole read
    builds. A whole read happens for a share not read before, when more than a few thousand paths
    changed at once, and when the difference cannot be read. Readers that arrive together take
    turns, so they share one read (`scripts/bench-folder-listing.mjs` measures it).
  - **A page's row state is read for the span of paths it covers,** from its lowest to its highest
    path in catalog order, not for the share: the download records are keyed by path like the
    catalog.
  - **"On this device" in a folder row, the header and a mirror's strip goes by this device's
    records,** matched to each file's current content in the summary's pass, not by looking at the
    disk: a file deleted by hand counts until its row is next read. A member's summary is therefore
    kept for one version of the download history as well as of the catalog, so every file that
    lands costs one more pass over the catalog while the folder is open.
  - **A selection is a rule, not a list of rows** (`contract/selection-rule.js`): ticked folders,
    single files, runs between two names, each with the filter it was made under. The window edits
    the rule and draws boxes from it; the worker resolves it against the catalog
    (`shares/share-selection.js`) for the strip's numbers and for the batch. A list of ticked rows
    cannot hold a folder whose rows were never loaded. Both sides read a run in the one listing
    order (`contract/listing-order.js`).
  - **The window keeps a page's last complete answer** when a later read comes back partial
    (`renderer/model/folder-pages.js`). A page scrolled away is read again when it comes back.
  - **The window follows an open folder by asking what changed** (`share:changes`,
    `renderer/model/folder-follow.js`, `hooks/useFollowedPages.ts`). A hint for the share asks from
    the token held; the changed rows are laid over the pages that hold them and no page is read.
    Only the pages in view of a folder where a file or subfolder came or went are read again, and
    after `many`, `unknown` or a failed ask all pages in view. Those re-reads run at once and then
    at most every 3 s with one last read as the burst settles, so a first index costs the rows in
    view once per interval at any folder size; the share's numbers are a separate, cheap read on
    every hint and stay live. Two rules keep a row from going back in time. The token is taken
    before the first page of a term is read. And every answer that lands is numbered: a page
    remembers the number current when its read started, and a change covers it only if it landed
    after that (`test/unit/folder-follow.test.js`). Do not put the `share-files` scope back on the
    pages: the store would then read every page in view on every change again.
  - **The list keeps every row's key and place until `rowAt` is another function,** which is every
    time an answer lands, in view or not. A page that lands after it was scrolled away has no
    subscription to report it, so its read reports itself (`onSettled`).
  - **Rows out of view are not in the document,** so each row carries its level, its place among
    its siblings and their number for assistive technology.
- **A shared folder that grows past the file limit keeps what it shares and holds the new files
  back.** The publish pass admits files new to the share only while it has room under
  `maxFilesPerShare`, and the watcher draws on the same room between passes
  (`folders/owned-room.js`); a file already shared is still updated, and nothing is retired to make
  room. The number waiting travels with the index status and shows as a strip on the owner's
  folder screen. It is held in memory and set again by the pass at start. Before 1.15 a grown
  folder published everything; holding back is acceptable only because it is said.
- **Departed members can linger.** Leave convergence rides the leaver's own `member/<S>` record. A
  peer that was offline at leave time keeps the member in its roster until that record replicates,
  and there is no third-party witness path.
- **The boot leftover sweep is irreversible.** The sweep fails closed
  (`src/shared/sweep/sweep-rules.js`): any gap in the wanted-set scan refuses the whole sweep, and
  absolute and ratio caps bound it. Refusals are journaled and retried at the next boot. A sweep
  that passes still hard-deletes by RocksDB range delete, with no undo and no audit row.
- **Mirror writes and deletions are unaudited.** A diverged local edit is moved aside before an
  overwrite (`preserveLocalEdit`), and deletions are ratio-capped (`shouldHonorDeletions`). Still,
  mirrored files are not made read-only, unlinks bypass the trash, and neither overwrites nor
  deletions write an audit row.
- **A deleted folder share leaves its catalog rows.** `owned-folder:delete` tombstones only the
  share record. Each file's path, size, mtime and hash stays in the owner's catalog for the life of
  the space.
- **Cancellation is mostly a discard.** Only `share:list-files` and the two folder-preview requests
  read `ctx.signal`. For every other request, a cancel drops the response while the worker finishes
  the work.
- **A headless back end is the build it is started from.** From a source checkout it reports the
  package's version and the dev release channel (`dev` is true, as for a source run of the desktop
  app). From an installed app's `app.asar.unpacked` it is that build: its version, channel and
  upgrade key, read from the `package.json` the packager unpacks beside it, and it refuses `--dev`.
  Which of the two is read from where the entry lives, never from a flag (`isInstalledRoot`). With no
  host to say otherwise, new spaces download to `~/Downloads`. An installed build reads its key from
  the system store; a checkout reads none unless `--dev --key-store system|file` names one, so it never
  touches the item an installed app keeps for the same data folder. A headless start
  protects the data folder as the desktop app does (`prepareStorageDir`, `src/shared/core/owner-acl.js`):
  `app-storage/` at 0700, and on Windows the owner-and-SYSTEM ACL, once. The desktop app uses a running
  back end of the same user, data folder and exact version instead of spawning (§2 Main process,
  "A running back end is used, not duplicated"), but cannot change its spawn-time settings, and
  restarts it only as its own login service's: for one started by hand, Free up, Start fresh and a
  restore onto an unlocked identity are not started, a relay identity change waits for the owner's
  restart, and its settings are whatever it was started with. It does not check the back end's release channel: a packaged app uses a `--dev` back end of
  the same version text. On Windows it
  does not use a back end that was started elevated: that pipe's owner is the Administrators group,
  not the user, and the app shows that Mirall is already running, as it does for any other version.
- **Preload has no structural contract.** `src/preload/preload.js` is sandboxed and unbundled, so it
  can't import `src/shared/contract/`. `test/invariants/preload-parity.test.js` checks its key set
  against `src/renderer/platform/global.d.ts`, but nothing checks signatures.

---

## 16. Identity & Security Model

### Master secret (M) & key derivation

A 32-byte **master secret M** roots every writable core's keypair and every local encryption key.
`src/shared/core/identity-keys.js` reproduces Corestore's derivation byte-for-byte, and content keys
use a separate namespace. M exists on disk only in `identity.enc`, wrapped (secretbox) under a
**KEK** from an unlock provider (`src/shared/core/unlock-provider.js`: `{ name, getKEK() }`). The
envelope records the provider's name and every unlock checks it, so an envelope sealed by one provider
fails with `IDENTITY_PROVIDER_MISMATCH` under another; a wrong KEK fails with `IDENTITY_UNLOCK_FAILED`.
`os-keychain` is the only provider: its key is kept in two places (below), and a second place is not
a second provider.

**Where the envelopes live** (`src/shared/contract/secret-files.js`): readers look for `identity.enc`,
`kek.enc`, `space-keys.enc` and `relay-ticket.enc` inside `app-storage/` first, then beside it (read
there since 1.12.0). `identity.enc` and `space-keys.enc` are read as v1 (secretbox) or v2
(XChaCha20-Poly1305 whose associated data authenticates the header, `mirall-identity|v|provider` and
`mirall-space-keys|2`).

**Where they are written:** inside `app-storage/`, once the store exists. hypercore-storage moves
every entry it does not know out of a store directory that has no `CORESTORE` into `db/` when the
store opens, so nothing of ours is created or moved inside before (`placeSecretFile`). `identity.enc`
and `space-keys.enc` are written in v2 only. The worker moves what a release before 1.16 left beside
the store, after the store opened: the identity is rewritten inside in v2 when it unlocks
(`identity.js`), the vault when it is read (`space-keys.js`), and `managed.enc` and
`instance-key.json` are renamed in (`key-files.js`). The inside copy is always written first, so a
crash part-way leaves a readable file and the next start finishes. An identity adopted from a
recovery key or restored from a backup is sealed beside the store, because no store exists while it
waits, and moves in the same way at the next start.

**The guard.** Once the identity is inside, its old place beside the store holds a fixed text instead
(`IDENTITY_GUARD`). It is not JSON, so a release before 1.12, which reads only there, fails instead
of minting a new identity over the data; 1.12 to 1.15 read inside first. A 1.16 worker that finds the
guard and no identity inside locks the identity (`IDENTITY_UNLOCK_FAILED`), so the user recovers it
or starts fresh: minting there would put a second identity over the store. An envelope beside the
store that holds another identity is renamed `identity.enc.superseded-<time>`, never overwritten.
A release before 1.16 cannot open a store once it moved: there is no downgrade. `kek.enc` and
`relay-ticket.enc` are main's, and main moves them before it starts the worker: `kek.enc` is renamed
in (`identity-kek.js`; a fresh install mints it beside, since the store does not exist yet, and it
moves at the next start), and the relay vault is sealed in (*Seed at rest*). On Windows, main sets
an owner-and-SYSTEM ACL on the user data folder (`src/main/storage-perms.js`); on POSIX,
`app-storage/` is mode 0700.

**The backup's key and locked boot.** The portable copy of the identity
(`src/shared/core/identity-recovery.js`) is a slot bundle (`master` = M; a reader ignores slots it does
not know) sealed with XChaCha20-Poly1305 under an Argon2id key from the user's passphrase, the header
bound into the associated data. It lives only in the backup folder (below); the user never handles it
as a file. When the KEK cannot open `identity.enc` (`IDENTITY_LOCK_CODES`), the worker does not crash:
`boot()` has already closed what it opened, the key stays held, and the entry serves only the process
handlers, `src/worker/ipc/identity.js` — `identity:status`, `identity:unlock-from-backup` and
`identity:set-aside` — the restore requests and `identity:unlock`, while the renderer shows the locked
screen above its profile gates. The screen offers three actions, each completing in the running
worker. "Try again" recovers a set-aside key file the keychain can open now, then main hands the worker
the key it holds (`identity:retry-unlock`); a key that locks it again answers false. Restore from a backup first tries the folder's key on
the data in place (`identity:unlock-from-backup`): when the store holds this identity's profile the key
is adopted, `identity.enc` is rewritten under the held KEK, and the profile is held as after a restore —
the local data stays, newer than any backup. Otherwise it restores a snapshot, which sets the local
data aside. Starting fresh moves the store's entries and its envelopes into
`app-storage.locked-<stamp>/` beside it; nothing is deleted. The device's own files (`kek.enc`,
`kek.key`, `relay-ticket.enc`, `instance-key.json`) stay with the device, and one found inside the store moves
beside it: the emptied store has no `CORESTORE`, and hypercore-storage moves every entry it does not
know out of such a directory into `db/` when the store next opens. Each recovery that changes what the held
key opens then opens the identity in the same process, through the same path as an unlock (pending
change put in place, `boot()`, every handler, `event:worker-ready` to every client), before it
answers; a reply therefore means the worker is live.

The window's connection survives that, so the renderer sees a second `event:worker-ready` of the same
epoch, which `createEventCursor` reads as a resume of a worker it already knew, not as a new one. The
answers it holds are the locked worker's, though: `profile:get` failed, `identity:status` said locked.
After the reply the locked screen calls `adoptOpenedIdentity` (`useIdentityStatus.ts`): it re-reads
`profile:get` first, because a failed read reads as "no profile" and would open onboarding over an
identity that exists the moment the lock lifts, then `resyncOpenedWorker` runs the re-read a new worker
earns (resync hooks, every active query, `identity:status` included), and the greeting events the
worker sends on re-attach (`event:state`, `event:profile-needed`) drive the rest. These requests
(`identity:set-aside`, and the restore requests) carry no renderer timeout. What still restarts the
worker are the cases whose data layer is already open: an onboarding restore, setting aside a restoring
identity, and leaving restore mode once released.

**Restore hold.** An adopted key restores the identity, not the profile, and whatever copy of the
profile this device has — a snapshot, or the data a locked device unlocked in place — may be shorter than what peers hold under
the same key: appending first would make every peer that sees both histories refuse the core for
good. So every adoption writes
`restore-hold.json` beside the store (`src/shared/core/restore-hold.js`), naming the bees that stay
read-only; `createBee` opens a held bee with `writable: false`, so no caller can append to it. While
the profile is held the worker boots in **restore mode** (`src/worker/boot.js`): the manifest caps, the
interrupted-leave and intent recovery, the membership backfill and the leftover sweep are skipped, the
network comes up as usual, and `RestoreCatchUp` (`src/worker/restore-catch-up.js`) downloads the
profile and lifts the hold once every connected holder is matched and a dwell has passed, or at once
when the device holds profile data and no space it knows has another member
(`src/shared/core/restore-hold-rules.js`). Losing a space takes away the members who would confirm
the profile, so while it is held leaving is refused and an owner's removal of this device is applied
only by the first worker that opens the profile released. The bee stays read-only in that worker; the next one opens
it writable. A device with no spaces reaches a holder through an invite:
the co-member regrants the space, and a grant and a join leave their profile writes to the next boot's
backfill. `identity:status` carries the progress; the renderer shows `RestoreScreen` and restarts the
worker into a normal boot once released. A key adopted at onboarding, or a restore set aside, cannot
move files under the open store: the worker leaves `identity-adopt.enc` or `set-aside.pending` beside
it, and the next worker applies them before the store opens (`src/shared/core/identity-adopt.js`).

**One identity, two installations.** The hold catches a copy that is behind, never one whose original
still runs: a live original is just another holder, the copy catches up to it, and then both write.
Peers prove their profile key on every connection with a signature over that connection's Noise
key, which is random per start, so a verified frame that names our own profile key on a Noise key
that is not ours can only come from another installation holding the master secret
(`isTwinFrame` in `src/shared/network/handshake-guard.js`; checked in `frame-intake.js` before the
frame is admitted, and on the content plane's hello). Both installations see each other and both
stop: every own bee `createBee` returns refuses `put`, `del` and a batch's flush, the request guards
and the background profile writers (`profileWritesPaused`) refuse first with `TWIN_STOPPED`, and the
other installation's connection is kept with its frames dropped, so `identity:status` can say
whether it still runs. A hypercore `'conflict'` on an own core (two signatures at one length) sets
the same stop as a split; hypercore does not persist it, so it is found again after a restart. The
stop is kept in `identity-twin.json` beside the store (`src/shared/core/twin-stop.js`) and lifts only
on `identity:twin-resume`, which the user asks for on the computer to keep and the worker refuses
while the other is connected. A start under the stop writes nothing to the profile, since a refusal
there would end it; `resumeWrites` (`src/worker/boot.js`) catches up when the stop lifts. The stop
belongs to its identity, so setting a locked one aside moves the file along. Deciding which side resumes is left to the user: neither copy can tell
which is the real one. A store folder copied by hand does not open at all (corestore refuses a moved
device file), so a backup restore is how two installations of one identity arise; the restore asks
for confirmation that the old computer is gone, and says when another computer last backed up into
the folder before its lease is cleared.

The default provider is a random KEK stored as `kek.enc`, encrypted with Electron `safeStorage`
(`src/main/identity-kek.js`). Main passes the worker the KEK, never M. **On Linux with no keyring,
safeStorage falls back to `basic_text`**, so protection degrades to disk encryption rather than
failing to start.

**The key in the system store.** A back end the login service started has no host to hand it the
key, and `kek.enc` opens only under Electron. So the same KEK is also kept as an item in the user's
system store, one per data folder (service `Mirall identity key`, account the store's path): Keychain
on macOS, Credential Manager on Windows, the Secret Service on Linux (`src/shared/core/key-store.js`,
opened for the build by `src/worker/key-store.js`). It is read through `@napi-rs/keyring`, a Node-API
module Bare loads, so the app carries no native code of its own; the worker imports the package of
its system by name (`src/shared/core/keyring-package.js`), because the library's own entry script
needs Node's `process`. The rules, each of which a later change would be tempted to undo:

- **The back end is the only reader and the only writer.** On macOS an item belongs to the program
  that wrote it: `bare` reads what `bare` wrote without a prompt, across updates signed by the same
  team, and the Electron app reading it would prompt. Main never touches the item; it keeps reading
  `kek.enc` and handing the key over, which is also what lets the app start a back end by itself.
- **Only the login service's back end uses the store** (`keyStoreFor` in
  `src/worker/headless-args.js`). A back end the app started is handed the key at every start and
  needs no item, and a read of a locked Linux keyring can put the keyring's unlock prompt on
  screen: someone who never turned the service on must not meet it. So with the service off the
  store is never read or written, and no item exists.
- **The item is written from the key that opened the identity**, after every opening, when it is
  missing or differs (`storeOpenedKey` in `src/worker/main.js`). That is the whole migration: the
  service's back end gets the item the first time the app attaches and hands its key over, which
  is the first start of the app while the service's back end is the one running. Until then a
  login finds no item and the back end waits for the app. A failed write is logged and never
  fails the opening.
- **The back end never mints a key.** With no item it waits for the app, as it always did. One
  process mints (main), so two can never seal one identity under different keys.
- **The provider name stays `os-keychain`.** The name is sealed into every envelope and checked on
  each unlock, and the key is the same secret, so a new name would lock every existing identity. A
  new name is for a different secret.
- **A headless worker unlocks by itself** (`src/worker/key-self-unlock.js`) through the key wait, so
  the stored key and a host's key share one queue. A stored key that does not fit locks the worker
  like any other; the host's key then opens it and replaces the item.
- **A locked store is waited for, not worked around.** On Linux the service can start before the
  login that unlocks the keyring: the read is repeated at a growing interval until it answers, and
  until then nothing is shared. The interval grows because every read of a locked keyring may put
  the keyring's own unlock prompt on screen.
- **On Linux only the Secret Service is a store**, GNOME's or KWallet's own; the library's fallback
  to the kernel keyring is turned off, since it does not outlive the session. Where no Secret
  Service answers, the key is kept in `kek.key`, mode 0600, a device file like `kek.enc` (inside
  the store, beside it after a set-aside, never in the set-aside folder): the weak protection the
  app already reports there, and the reason the file is never written while a store answers, locked
  or not. Once a store takes the key the file is removed: a key found in the file is written to the
  store again at every opening, and a store that can be read but failed one write counts as
  answering.
- **A development build uses no store unless told to.** The item is keyed by the data folder, which a
  checkout can share with the installed app, and an item rewritten by another program prompts on
  macOS. Tests name the file store (`--key-store file`) and never touch a system store.

The packager keeps the module of the system and processor it builds for and fails without it
(`keepTargetKeyring` in `forge.config.js`): npm installs only the build machine's, and the macOS x64
build runs on an arm64 machine, which first installs the other one from the lockfile, checked
against its integrity (`scripts/build/install-target-keyring.mjs`).

**The RocksDB seed is never the identity.** A fresh install gets an independent random M. A store
that predates the envelope keeps its seed as M, fsyncs the envelope, then replaces the seed and
makes a best-effort attempt to compact away the old blocks (`src/shared/core/identity.js`).

### Encryption at rest

The local-only bees (`LOCAL_BEE_NAMES` in `src/shared/core/store.js`: spaces, downloads, pending
transfers, reclaim, mounts, migrations and the audit log) are encrypted under an M-derived key. The
overlay's local index cores are encrypted under a second M-derived key. Anything peers must read is
not encrypted with M:

- The **profile bee replicates in plaintext**.
- Share catalogs are encrypted with the space's SCK (§3.7).

### Space content key (SCK)

Each space has a symmetric key that encrypts its catalogs. **Holding the SCK is read access**, which
makes approval a cryptographic gate.

- The creator derives epoch 0 from M.
- Joiners receive the key at approval, sealed to their bound ed25519 signer key
  (`src/shared/spaces/sck-seal.js`).
- Members keep keys in the vault `space-keys.enc`, which is wrapped under an M-derived key and holds
  each space's current epoch plus its history.
- Every key carries an **epoch**, named by the space record, the vault entry, the published catalog
  key and the grant frame. A missing field reads as 0.
- Only epoch 0 can be re-derived, and only by the creator. After a rotation, even the creator holds
  the key only in the vault. No code path mints an epoch above 0 yet.
- A member takes the key of a later epoch from a `membership:grant` too, but only from an **owner**
  of the space and only for an epoch above every one it holds (`onNextEpochKey` in
  `src/worker/ipc/membership.js`). Whoever sets the key decides who reads on, which is what a
  removal is for, so a plain member's key is refused, and a key in hand is never replaced. The key
  is kept beside the earlier ones; the member's own epoch stays, because its own file lists are
  encrypted under that epoch's key and would be opened under the wrong one if the record moved.

### Principals: org, person, device

The contract (`src/shared/contract/principals.js`) names three tiers: `PersonKey`, `DeviceKey` and
`OrgKey`. Today person and device both equal the profile key, which is the hex manifest hash of the
profile core. `orgKey` is always null. `principalRef()` is the one place that equality is written
down, so a future device roster changes one function. A space role names the installation, not the
person (§6, *Roles and removal*), so it stays correct when person and device part.

A **Noise key is never an identity**: it identifies one socket, and a peer's control and content
sockets have different ones. The **wire spelling doesn't follow the vocabulary**. Frames keep
`profileKey` / `granterKey` / `joinerKey` and bees keep `publicKey`, because there is no
frame-version negotiation. A renamed field fails `validSenderFrame` and is dropped, so two versions
would connect and never become members of each other.

### Handshake identity binding

Handshake, membership request/grant/deny/cancel and leave frames carry a signature from the profile signer over
the socket's Noise key; handshakes also cover the participation id (V2).
`src/shared/network/handshake-guard.js` checks the signer against the claimed profile key's manifest
and verifies the signature. The result: frames are attributable, and a third party can't impersonate
a member or evict one.

- **Always enforced.** A frame whose binding does not verify is dropped at intake, and a
  membership:grant is accepted only from a granter whose binding verifies; there is no flag to turn
  it off. A locally replayed frame (no peer) is trusted and never bound.
- Leave frames are always checked.
- A membership deny or cancel that names no sender is dropped; one that names a sender always has
  its binding checked (§4.2).
- The V2 participation-id binding is best-effort: a V1 signature over the Noise key alone still
  verifies during rolling upgrades.
- The binding does not cover the space reference; the reference is itself derived from the sender's
  Noise key, so it names nothing on another connection.

### Membership

Joining is request → approval. A **membership grant** carries the sealed SCK and asserts the space's
member-set root (the creator), authenticated by the granter's binding. **A plaintext SCK is refused
as a downgrade**, and the sealed field is length-bounded. Rosters fold as an **OR-Set** with
tombstones. The root is pinned to the creator and adopted only from an authenticated assertion. A root taken from a bearer invite hint stays *provisional*
(`creatorUnverified`) until confirmed.

### Serve authorization

File bytes are served only when all three gates pass
(`src/shared/transfer/overlay/overlay-authorize.js`, wired in `overlay-instance.js`):

1. The requester's profile key is authenticated on the requesting socket (control or content plane).
   This is only as strong as the binding enforcement above.
2. A per-requester rate limit admits the request. This gate is skipped when re-validating a grant
   this peer already issued, such as on an epoch bump.
3. The requester is an approved member of some space that advertises the content hash.

**A denial looks exactly like "I don't hold this file"**, so membership can't be probed. Locally,
only `UNAUTHENTICATED` and `NOT_A_MEMBER` count as refusals and are audited as
`security.serve_denied`. `NO_SOCKET`, `RATE_LIMITED` and `NOT_HELD` are normal operation and record
nothing: a requester may ask any peer it is connected to (releases before the fetch gate ask every
one), so being asked for unadvertised content is routine.

### Fetch authorization

A content request goes only to a peer whose socket carries the file owner's authenticated identity
(`makeHolderAuthorizer` in `overlay-authorize.js`, the engine's `holderAuthorizer` opt), so a socket
that merely shares the content topic never learns which hashes we fetch. A chunk map is adopted only
from a peer that was asked, and only if it matches the catalog size and that size's chunk tier (sum,
entry count, per-chunk length); a second map that differs from the adopted one drops its sender as a
source. A refused map never reaches `startReceive`, so it cannot create, truncate or reset a partial;
with no peer left the fetch reports no holder and the stall retry takes over. Transfer
control/progress frames go only to the peers asked for that hash.

A chunk is taken only from the peer it was requested from (and charged to), so no other peer can
write, refund or overrun the download cap. The overlay's path-sync messages (sync state, chunk cancel,
transfer complete, conflict) keep their positional slots but are ignored, no sync feed is announced,
and index compaction drops any sync rows a peer planted earlier.

### Resource bounds

`src/shared/core/runtime-config.js` centralizes the DoS budgets: caps on peer-supplied data,
peer-read timeouts, the identity-frame limiter (its burst scales with the topics a socket has
proven) and the serve limiter. Each key has one row in `runtime-config-schema.js` with its default
and, optionally, one of the six rules in `runtime-config-rules.js`.

- **Rules apply when a getter reads, not when config is built.** The live setters feed their own
  output back in, so `buildConfig` must stay a no-op on it.
- A budget that is multiplied by a count, or divided into elapsed time, is clamped finite and within
  bounds. A hand-edited `Infinity` or `0` therefore can't silently disable a lane.
- Most keys have no rule and are read raw. Adding a rule changes a DoS bound, so it needs a
  behaviour test.

---

## 16b. Local backup (`src/shared/storage/backup/`, `src/worker/backup-service.js`)

Behind the `localBackup` feature flag (off by default). A backup is a **logical, per-core delta**,
not a copy of the database files: `inventory.js` lists every core with its role (own bees by their
M-derived discovery keys; the overlay index, rewrite scratch and plaintext predecessors are skipped),
`capture.js` snapshots each core and exports its changed range as hypercore's own replication proofs
(`core-proofs.js`, the one module that touches hypercore internals, pinned by a shape test). A restore
applies them exactly like blocks from a peer, so a changed block or a gap is refused, encrypted cores
stay ciphertext, and a core on a later fork is applied as a reorg. `manifest.js` keeps a chain of
ranges per core and starts it over when the core no longer extends what was captured.

The repository (`repo.js`) is the folder the user chose (`folder-target.js`), with no folder of its
own inside it: a header with the
repository key wrapped under an M-derived key (only this identity opens it — a wiped app with a new
identity can never write into the old backup), write-once objects sealed with XChaCha20-Poly1305 and
padded to 4 KiB, one sealed manifest per snapshot named by sequence number, and a lease per writing
install. The chosen folder is never created, so an unmounted share reads as offline, and a backup
starts only in a folder that already holds one (its header or `keys/`) or holds nothing besides
what the system, a drive root or a sync client leaves there (`contract/backup-folder.js`). The
main-process picker checks the same rule, so setup refuses such a folder at the first step; Settings
→ Change refuses it in `configure` without writing to it. One run
(`backup-run.js`) takes the lease, captures against the latest snapshot, adds the key vault and
the preferences that follow the user (`BACKUP_SETTING_GROUPS`: appearance, downloads, bandwidth caps,
notifications) from `config.json`, and writes the snapshot last. It plans every core before
uploading anything, and writes a snapshot only when something besides bookkeeping changed
(`snapshot-rules.js`: the activity log, download and transfer records, storage measurements and
migration marks ride along in the next one; members' catalogs do bring one about). Each snapshot
records its spaces, the spaces left within the last month with the snapshot from before
(`departures`), and the store's vitals (`loss-check.js`); a drop against the last unflagged snapshot
(profile shorter, spaces or cores halved, profile + intents + own catalogs down by 30 %; local bees
never count, since a purge or rewrite shortens them on purpose) flags it as **suspect**, until the
drop has lasted a week and becomes the normal. Retention (`retention.js`, `prune.js`) keeps the
newest snapshot, the newest healthy one at least 0 / 1 / 2 days, 1 / 2 weeks and 1 / 2 months old,
and for a month the first flagged snapshot of a loss with the last healthy one before it and the
snapshot from before a space was left — about seven, each one a reason to pick it at restore.

`Backup` (the worker subsystem) runs two minutes after boot, hourly, and after changes: every append
to an own bee (except the activity log and maintenance markers) is an everyday change, and a space
created, joined or left or a new space key is urgent (`schedule-rules.js`). It does not start while
anything is held (restore mode, or a catalog still waiting for its space); the status then reads
`paused`, and the backup starts in the same session once the last catalog is released. On quit a run in progress or a
due one gets a short cutoff and writes nothing if it misses it. The folder and repository id live in the worker's `settings.json` under `backup`.
A restore puts the carried `downloads` folder and `network` caps back into `settings.json` itself
(never the relay, nor the recent download folders: paths on the device that made the backup) and hands the json to the renderer, which gives main its `appearance` and
`notifications` groups (`backup:apply-settings`). Those two groups are the app's and the worker never
stores them as settings: it leaves them in `restored-app-settings.json` beside the data
(`contract/backup-settings.js`), so a restore made with no app running loses nothing. Main applies
that file when it loads `config.json` and removes it, after `config.json` is on disk; a window that
applied the answer itself removes it at once, since a file that stayed would be applied again at the
next start over a later choice. Making a backup, the worker reads the same two groups from the app's
`config.json`: the one file it reads that it does not own. Requests:
`backup:status`, `backup:configure`, `backup:turn-off`, `backup:run`; a status change pokes
`event:storage-updated`.

**Restore.** Offered over a locked identity, or one nobody has used yet
(`src/worker/ipc/backup-restore.js`); it opens the key the backup folder keeps with the passphrase,
since the backup holds no device-bound key. `backup:inspect` lists the snapshots the key opens; `backup:restore` rebuilds the
chosen one into `app-storage.restoring` beside the store (`restore.js`: every core checked against its
recorded length and tree hash), seals the identity into `identity-adopt.enc` and writes
`restore-pending.json` last. Before a store opens — at a locked worker's next opening, which follows
the restore at once, or at the next worker's first — the current data is set aside and the staging
store moved in with `CORESTORE` last (`identity-adopt.js`). An unused identity's store is open while
it restores, so its restore, like setting a restoring identity aside, waits for the next worker. The profile and the own catalogs
come back **held**: `RestoreCatchUp` follows each one to the copies its space's members hold, releases
a catalog writable as soon as it matches (or at once when the space has no other member), and ends
restore mode when the profile matches. No backup runs while anything is held. Setting up a fresh
profile, or adopting another key, drops a restore that has not reached a restart. The settings the
snapshot carried go back through main (`src/main/backup-settings.js`), each group through the config
store's own setter, and the window adopts them at once.

**The key in the folder.** Setup (`backup:setup`) takes the folder and a passphrase together:
the backup's key is sealed under the passphrase, written to `keys/` in the folder (`folder-key.js`,
write-once names, older keys removed after), opened back from there, and only then is the first backup
run — a backup never exists without a key known to open it. A folder holding another identity's backup
is refused before anything is written. The worker keeps the same sealed file in
`backup-state.json` beside the store (with the last success, the key's dates and the prompt state;
not `config.json`, none of it is a preference) and puts it back into the folder whenever a run finds it
missing; a device with no record (a restored one) takes the folder's key when it is its own. A restore
then needs only the folder and the passphrase (`backup:peek` shows the backup, its key's date and its
newest snapshot's time before any passphrase; `backup:inspect`/`backup:restore` open the folder's
key, and a folder without one cannot be restored). `backup:check-key` (through the shared passphrase
throttle), `backup:new-key` (a new passphrase seals a new key) and `backup:prompt` serve the rest.

**Prompts** (`prompt-rules.js`, pure): the offer goes to anyone with a space, or a device without a
system keychain (`identityWeak` in the bootstrap frame); "Not now" holds 30, then 60 days, three times
at most, and turning the backup off ends it. The passphrase check comes 14 days after a key, then every
182, with one week's grace per cycle and an opt-out. A backup with no success for 10 days is `stale`.

**UI** (flag `localBackup`, which main also hands the renderer in the config snapshot) is one
concept — the backup, opened with a passphrase — on one screen. Settings → **Backup**
(`BackupSettings.tsx`) leads with the verdict and its one action (`VerdictBanner.tsx`; `verdict` in
`backup:status`, `protectionVerdict` in `prompt-rules.js`, copy keys in `model/protection-view.js`),
the restore's progress while one is held, failures and a flagged backup; below it the "Back up
automatically" switch (on runs the setup, off asks first), the folder, and the passphrase (Check, the
reminder `backup:reminders`, Change). Profile → This Device has one **Backup** row (verdict dot and
summary) that opens it, as do the stale toast (`BackupToastBridge.tsx`) and the restore banner. The
two-step setup dialog (`BackupSetupModal.tsx`: where, then the passphrase; the outcome is a toast),
the offer or check card on Spaces (`BackupPromptCard.tsx`) and one restore dialog
(`RestoreBackupModal.tsx`, opened from onboarding and the locked screen) complete it.

## 16b-1. Feature tips (`src/shared/tips/`, `src/worker/tips-service.js`)

A tip is a card on Spaces (`components/tips/TipCard.tsx`) naming one feature the person has not used.
The worker decides which is due, on each read of `tips:due`, from pure rules over a per-device record
and live facts (spaces, their members, roles, icons and download folders, own folders and mirrors, the
profile picture, the transfer limits, the store's size measured at most daily in the background).
`tip-conditions.js` says when each tip applies, `tip-rules.js` when one is offered (tested by
`test/unit/tip-conditions.test.js` and `tip-rules.test.js`). At most one a week, each tip once, none
before there is a space or in the first week of use, and none while the backup question is due: the
two cards share one slot and the backup question protects data, so it goes first. The order of
`TIP_ORDER` is the order of value: how Mirall differs from cloud storage first (files reachable only
while Mirall runs, device to device, unsharing deletes nothing, a mirror keeps edits aside, a second
owner), then sharing, downloads, people, getting around and comfort. At one a week the list lasts
months, so a new tip is placed by its value, not appended. Two tips drawn from one signal (Check a File
and Transfer Details both follow a large download) are kept four weeks apart, so they never read as
one nag.

**The record** is `tips-state.json` beside the store (`tips-state.js`, shaped by `tip-record.js`):
which tips were shown and dismissed, and what the conditions read about the person's own use, as flags,
counts, day counts, times and space or folder ids only. A folder name or a file's folder on disk is
reduced to a short key (`keyOf`) before it is kept, so the record never holds a name or a path. The
data layer reports what it sees through `tip-hints.js` without importing the service; what only a
window sees arrives as `tips:space-opened`, `tips:palette-opened` and `tips:noted` (one `TIP_NOTE`
vocabulary in the contract). `test/invariants/tip-signals-wired.test.js` holds every hint and note to
a sender and to the service. Two facts belong to the window process, whether Mirall starts at login and
whether the "File delivered" alert is on: the window sends them with `tips:due`, and the service keeps
the last ones for `tips:answer`, rather than the worker keeping a second copy of a main-process
preference. "A member waited for you" has no record of its own, since an offline owner hears nothing:
it is read as a member's copy of your file starting within ten minutes of Mirall starting, when queued
downloads resume. The Activity Log is not the source: the person can switch it off, it drops
rows past its rate cap, and what a tip knows must not depend on what is recorded. Nothing in the record
is written to the Activity Log, backed up, or sent to an organization or to Mirall
(`test/integration/tips.test.js`). `MIRALL_TEST_TIPS=1`, honoured only by an unpackaged build, offers
every tip in order regardless of the record and the facts, so `s219` can show each one without
bringing about its condition.

**Why a card and nowhere else.** A dialog or a toast interrupts, the banner slot is the update's, and a
desktop notification reaches people outside the app for something that is not news. A card on Spaces
cannot sit over a transfer, a dialog or an error. A tip never takes focus and is not a live region.

**Switching tips off** is the `showTips` preference in `config.json`'s `general` group (General →
Tips); the card itself carries no way to switch them off; the window applies it, since the worker reads no main-process
preference. It is free for everyone and stays that way: a tip is help, and help is neither sold nor
taken away by paying. An installation an organization manages shows tips like any other; a setting
for an organization would be a change to the managed-configuration contract.

## 16c. Managed configuration (`src/shared/managed/`, `src/worker/managed/`)

An organization locks settings on an install through its Console. The activation link
(`mirall://license/a/<code>`, from `<links>/license#a/<code>`) carries a license key, the
organization's drive key and an API base, and is trusted for nothing: main checks its shape only
(`contract/activation-syntax.js`) and only on a channel that pins signing keys
(`contract/managed-trust.js`); the worker decodes it and fetches the organization's bundles.

- **What is trusted.** A bundle is verified exactly like the Console's reference verifier
  (`verify.js`, same step order and failure names, pinned by the Console's `bundle-v1.json`): a
  pinned Ed25519 signature over the header, bound to the drive key, never older than the last
  applied, sealed to this license key's derived X25519 key. The organization's name and the API base
  shown or used come from the signed document only.
- **Where it lives.** `managed.enc` inside the store, sealed under an M-derived key, moved aside with
  the identity files and never in a backup; the drive replica in `<dataDir>/managed-store/`.
- **The gate.** `ManagedConfig` starts on every boot and holds nothing until a license is accepted.
  Preview is one HTTPS read that writes nothing. Licensed, it reads the drive (a Hyperbee) on a swarm
  and DHT node of its own, and asks the Console over HTTPS only while no drive peer is connected. A
  failed poll backs off towards the hourly one, every delay jittered. A bundle that verifies nowhere
  is logged and named in `health().lastRefusal`.
- **Connect and Leave.** Both are the host's alone (`requireHost`). Each stops the sources first and
  opens a new generation, so a fetch or reread still answering applies nothing over them. The link of
  the organization already connected changes nothing. Any other is written to `managed.enc` before
  anything about the previous one is undone; a failed write restarts the previous sources. An
  organization's relay mode reaches the open connections as a set mode does (`followRelayConfig`).
- **The overlay.** `core/managed-overlay.js` holds the organization's locked values (null when
  unmanaged); `core/managed-effective.js` puts them over the person's own, which are never written
  with them, so leaving restores the person's settings. Persistence reads the stored values
  (`getStoredAuditConfig`), behaviour and views the effective ones. A locked setter refuses a change,
  never a re-send of the effective value (`assertUnlocked`). While recording is locked on, nothing
  may delete what it requires (`assertRecordKept`). A purge is refused, checked again at the moment
  of the wipe, and so is a lower row cap. The config view carries this as `deleteLocked`, and export
  stays available.
- **Backup folder.** An organization's per-platform template resolves on the device
  (`path-template.js`, pinned by `path-template-v1.json`); the managed repository's id lives in
  `backup-state.json`, beside its own `setupAt` and `lastSuccessAt`. Setting it up or turning it off
  never touches the person's own record, and a success counts for the folder it was written to. The
  share's base must exist, and only the device's folders below it are made.
- **The way to the Console.** The signed document may name the Console's address
  (`endpoints.consoleUrl`), and that is the only place the app learns it: a self-hosted Console sits
  on any host, so an address derived from the API base would be wrong there, and the activation
  link is unsigned. `consoleUrlOk` in `managed/document.js` holds the Console's rule (https, no
  credentials, query or fragment, written as a browser writes it), pinned by `bundle-v1.json`; an
  address that breaks it is dropped and the configuration still applies. Without an address there
  is no entry point at all, never a disabled one. With one, the Organization page has an
  Administration row, the palette a command (`organization.console`), and the native menu an
  Organization item beside Preferences (the application menu on macOS, File elsewhere) whose
  Console entry runs that same command, so the address is opened in one place. The app cannot tell
  whether the person has a Console account, so every entry point is shown on every managed install
  and names its audience in its own text; a menu item has no description, hence the long label. A
  revoked license keeps them: an administrator may be at the computer to sort it out.
- **Instance reports.** `InstanceReporter` (`worker/managed/instance-reporter.js`) tells the
  organization what its fleet view needs: the app version, channel, platform, OS release, the short
  computer name, the applied profile version, the refused and ignored keys, and the backup's
  protection. It sends a report when it starts, on every newly applied configuration, every 24 h and
  on Leave, as `POST <apiUrl>/v1/instance-enroll|instance-report`. The wire format is
  `managed/upward.js`, pinned by the Console's `upward-v1.json` and `upward-v1.schema.json`.
  - **Keys.** Requests are signed with a random Ed25519 **instance key**. It lives in
    `instance-key.json` inside the store (0o600, not sealed, and kept with the device on set-aside,
    which moves it beside the store until the next start moves it back, because it names the
    computer, not the person).
  - **Enrollment.** The first request enrolls the key with the license's derived enrollment key, so
    the license key itself is never sent. Each key belongs to one license, and replacing the
    organization first sends the old key's `left`.
  - **Copy detection.** Every request carries a `reportCounter` that is stored before the request is
    sent. A second computer holding a copied key is the only way the Console can see an equal or
    lower one.
  - **Never blocking.** A failure only delays the next report, and no report is queued. A wrong
    clock is corrected from `serverTime` once. An unknown key enrolls again. A 410 is stored with
    the key: the view shows `revoked` at once on every later boot, and nothing more is sent, while
    the configuration stays applied.
  - **One request at a time.** Each start or stop opens a new generation, and an answer for an
    earlier one changes nothing. A change applied while a report is answering is reported right
    after it. The start report waits for the backup to open (`backupOpened`).
  - **Leave.** Leave waits for a report still in flight, then sends `left` once. That is all within
    a five-second budget, and Leave goes ahead whatever the answer. It then removes `managed.enc`
    and the key last.
- **Forwarding.** While the applied configuration locks `audit.forwardingEnabled` on, `AuditForwarder`
  (`worker/managed/audit-forwarder.js`) sends the Activity Log to the organization as
  `POST <apiUrl>/v1/audit-ingest`, signed with the reporter's instance key and clock. An event is ten
  fields built by name (`forwardedEvent` in `managed/upward.js`): what happened and when, never a
  name, key, id, path, subject or search text. A stored code outside the contract's spelling goes as
  null, since one off-shape value refuses the whole batch. Only the organization's lock turns it on;
  the person has no setting of their own for it.
  - **Start.** Forwarding starts at the row that records the lock (`managed.joined` or
    `managed.changed`), and nothing recorded before it is sent: the person was told when it starts,
    not that their history goes too. Losing the lock, Leave and another license drop the position,
    so a later lock starts anew and never sends what was recorded in between.
  - **Report first.** The Console accepts events only while the configuration this install last
    reported locks forwarding on. So nothing is sent until a report naming the applied
    configuration was accepted in this process; a batch that outran its report would be answered
    `forwarding_off`.
  - **Position.** The next seq to send is the `forward` key of the audit bee
    (`audit/audit-forward-state.js`), not a file beside the instance key. A wiped log takes it
    along, where a position kept elsewhere would outlive the rows it points into. While one exists,
    `initAuditLog` never starts `seq` below it, so a log that retention emptied cannot hand out a seq
    the Console already holds. The person cannot delete the log while forwarding is locked on
    (`recordKept` in `core/managed-overlay.js`): a log started again would number its rows from 0,
    and the Console drops a seq it holds as a duplicate.
  - **Answers.** A 2xx moves the position past the batch; a position that is not stored sends the
    batch again, which the Console counts as duplicates. A batch the Console refused (a 4xx whose
    body names its error, such as 400, 413 or 422) is passed over, not retried: it is refused the
    same way every time, and stopping would end that computer's forwarding over one bad batch. A
    4xx without the Console's error came from something in between and is tried again like a 5xx:
    passing it over would throw the whole backlog away during a gateway outage. The events stay in the person's own log. The
    refusal is logged with its status, error and field name only. It is not an Activity Log kind,
    which would itself be forwarded and put the Console's faults into the person's record.
    `forwarding_off` and any other 401 wait for the next accepted report (a 401 asks for one), and
    a 404 or 410 waits for a newly applied configuration or the next start. These pause rather than
    end, because each can follow from a Console state the next report or configuration clears. A
    network error, 429 or 5xx keeps the batch and retries, after `retry-after` or from a minute,
    doubling to at most an hour, jittered. A wrong clock is corrected once, as for reports.
  - **Cadence.** Up to 500 events a batch, about a minute after new activity
    (`managedForwardDelayMs`), at once while a full batch was just accepted. The organization reads
    this for audit, not live. There is no batch splitting: 500 of the largest events the contract
    allows fit under the call's byte cap, which `managed-forwarded-events.test.js` holds, so a 413
    is a refusal like any other. Recording, reports, Leave and shutdown never wait on a forwarding
    request: the log tells the forwarder of a new row through one append listener that cannot throw
    into the write, and there is no queue beside the log.
- **UI.** `managed:get` is the renderer's one source of what is locked (`useManaged`); controls take
  the generic `Lockable` state and a `ManagedNote`. About gains an Organization row to its page,
  which lists the settings it manages, one row per settings page with the locked values in the
  words of their controls (`model/managed-rows.js`). Back from a page opened there returns to it.
  While forwarding is locked on, the Activity Log settings and that list say that activity goes to
  the organization and what is sent (`sendsActivity`); the details of reports are in the privacy
  policy, not the UI.

## 17. Glossary

Holepunch stack terms (Bare, Hypercore/"core", Hyperbee/"bee", Hyperdrive, Corestore, Hyperswarm,
Noise, Protomux) carry their upstream meanings; see [docs.pears.com](https://docs.pears.com). The
worker runs on **Bare**, not Node.

- **Space**: a shared topic, and the unit of membership, discovery and sharing.
- **Loose file**: a file shared into a space individually. Peers download it explicitly; it never
  auto-syncs.
- **Share / owned folder**: a local directory tree an owner publishes into a space.
- **Foreign folder / mirror**: another member's share, materialized read-only to a local folder.
- **Mount**: the link between a share and a local disk path, on either side.
- **Share record**: the `share/<spaceId>/<shareId>` row in the owner's profile bee. It is
  tombstoned, never deleted (`src/shared/shares/shares.js`).
- **Catalog**: the owner's replicated, SCK-encrypted per-space bee of `file/<shareId>/<relPath>`
  rows. Loose files sit under `LOOSE_SHARE_ID` (`src/shared/shares/own-catalog.js`; peers read it
  through `src/shared/shares/peer-catalog.js`).
- **Registry**: the merged share records for a space, own plus every member's
  (`src/shared/shares/share-registry.js`).
- **Listing**: the display rows of one share (`src/shared/shares/share-listing.js`).
- **Catalog batch**: the buffered writer a bulk publish pass writes through
  (`src/shared/shares/catalog-writer.js`).
- **Overlay (backend)**: the content-addressed serve/fetch engine. Bytes come from holders' real
  files on disk.
- **Content hash / chunk map**: a file's whole-file hash and its per-chunk hash list. Both are
  computed at publish and verified at fetch.
- **M / KEK / SCK**: master secret, key-encryption key, space content key (§16).
- **Person / device / org key**: the principal tiers (§16).
- **Profile key**: the wire and bee spelling of the person key. It is the profile core's manifest
  hash, sent as `profileKey` on frames and stored as `publicKey` in rosters.
- **Identity binding**: the signature that ties a profile key to a socket's Noise key (§16).
- **Participation id**: a member's per-space, per-participation id, derived from M and `driveSuffix`
  and sent as `driveKey` (§3.5).
- **Membership grant**: the approval frame that carries the sealed SCK and the authenticated
  member-set root.
- **OR-Set / LWW / TOFU**: the add/remove set for member records; last-writer-wins for single-value
  records; trust on first use, held provisionally until authenticated.
- **Tombstone**: a record kept with `deletedAt`, so replicas can tell "removed" from "never seen".
- **Capability flag**: a `caps/<feature>` row in the profile bee. If it is absent, the peer doesn't
  publish that data; it does not mean the data is gone.
- **Presence lease**: a short-lived, re-announced liveness claim. When it expires, the peer counts
  as offline.
- **Hint / `event:reconcile`**: a coalesced worker → renderer signal meaning "this scope changed,
  refetch".
- **Audit tier**: the confidence recorded on each audit row. A is first-party. B is a peer action
  authenticated on the socket. C is derived from a peer's replicated bee, with a self-reported
  timestamp.
- **Partial**: an in-progress download, `*.mirall.part`, renamed atomically on completion. The
  suffix is defined in `src/shared/transfer/partial-suffix.js` and injected into the overlay
  engine. A plain `.part` would collide with browser downloads.
- **Pending transfer**: the persisted row for an unfinished download, which drives resume and the
  paused and error states.
- **Channel**: a release line (`dev` / `staging` / `prod`), each with its own update drive.

