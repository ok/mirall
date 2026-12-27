import { spawn } from 'node:child_process'
import { rmSync, openSync, closeSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { ad } from './agent.mjs'
import { chromiumDriver } from './chromium-driver.mjs'
import { tile } from './layout.mjs'
import { workDir } from './paths.mjs'
import { MainChannel } from './main-channel.mjs'
import { opensBehind, windowsInFront } from './window-order.mjs'
import { POLL_MS, mirallWindows, REPO, STORE_RELEASE_TIMEOUT_MS, storeHeldByApp, background, driver, WINDOWS } from './ax-support.mjs'

import { withAx } from './ax.mjs'
import { withFlows } from './flows.mjs'

// The binary itself, not the .bin wrapper: the spawned process is then the one that owns the window.
const ELECTRON = createRequire(import.meta.url)('electron')

class InstanceBase {
  constructor({ name, bootstrap = null, slot = 0, total = 2, flags = null, env = null }) {
    this.name = name
    this.bootstrap = bootstrap
    this.slot = slot
    this.total = total
    // Merged over feature-flags.json via MIRALL_FEATURE_FLAGS.
    this.flags = { ...(flags || {}) }
    // Extra MIRALL_* hooks for this instance's process only, so one peer can differ from the rest.
    this.env = { ...(env || {}) }
    this.store = workDir(`store-${name}-`)
    this.downloadFolder = workDir(`dl-${name}-`)
    this.proc = null
    this.main = null
    this.windowId = null
    this.pid = null
    // agent-desktop 0.3.0+ resolves a ref against the latest snapshot saved in its
    // --session namespace, so snapshot-then-act across separate CLI processes only
    // stays coherent when both share one session. Give each Instance its own
    // namespace (id sanitised to [A-Za-z0-9_-], <=64 chars) so two peers' snapshots
    // never clobber each other's latest. this.ad threads the session onto snapshots
    // and ref-consuming actions (the calls whose ref must resolve cross-process).
    this.session = `mirall-${name}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64)
    this.ad = driver() === 'chromium'
      ? chromiumDriver(() => this.main)
      : (a, opts = {}) => ad(a, { session: this.session, ...opts })
  }

  async launch({ onboard = true } = {}) {
    const env = {
      ...process.env,
      MIRALL_NO_DEVTOOLS: '1',
      MIRALL_FORCE_A11Y: '1',
      MIRALL_VERBOSE: '1',
      MIRALL_DOWNLOAD_FOLDER: this.downloadFolder,
      MIRALL_WINDOW_BOUNDS: JSON.stringify(tile(this.slot, this.total)),
      ...this.env,
    }
    if (this.bootstrap) env.MIRALL_DHT_BOOTSTRAP = JSON.stringify(this.bootstrap)
    if (this.flags) env.MIRALL_FEATURE_FLAGS = JSON.stringify(this.flags)
    if (background()) env.MIRALL_FE_BACKGROUND = '1'
    this.logPath = `${this.store}.log`
    const logFd = openSync(this.logPath, 'w')
    // Electron directly, not `npx electron-forge start` (whose start step builds nothing here) — the
    // wrapper costs seconds per launch. `--inspect=0` goes after the app's own flags, which its argv
    // parser reads from position 2; it opens the main-process channel background mode drives.
    // Background: AppKit's window-state restorer runs at every launch and, once done, makes the
    // window it finds key — on macOS 27 that activates the app, so the inactive window would take
    // the user's focus whenever the restorer finishes after the window appears. The argument-domain
    // default switches the restorer off for this process only; the app's argv parser ignores it.
    const launchArgs = ['.', '--no-updates', '--storage', this.store, '--inspect=0']
    if (background() && process.platform === 'darwin') launchArgs.push('-ApplePersistenceIgnoreState', 'YES')
    this.proc = spawn(
      ELECTRON,
      launchArgs,
      { cwd: REPO, env, detached: true, stdio: ['ignore', logFd, logFd] },
    )
    // The child dup'd its own copy of the log fd; close ours so 82 sequential
    // launches in a full run don't leak 82 descriptors in the test runner.
    closeSync(logFd)

    this.pid = this.proc.pid
    // Background: the window opened inactive and the MIRALL_FE_BACKGROUND hook keeps its renderer
    // painting; focus emulation makes the page behave as the focused one (document focus,
    // clipboard writes) without the app ever becoming frontmost. Foreground: raise the new window
    // so Chromium paints it — unconditional (not via focus()) because focus() no-ops for single
    // instances, and a renderer that never painted leaves snapshots empty.
    if (background()) {
      this.main = await MainChannel.open(this.logPath)
      await this.main.focusEmulation()
      const source = await this.main.mediaSourceId()
      mkdirSync(WINDOWS, { recursive: true })
      writeFileSync(path.join(WINDOWS, source), '')
      // `window:<number>:0`, whose window server number agent-desktop writes as `w-<number>`.
      this.windowId = `w-${source.split(':')[1]}`
    } else {
      this.windowId = await this._windowOnScreen()
      await ad(['focus-window', '--window-id', this.windowId], { allowError: true, headed: true })
    }
    await this._waitForAx()
    if (background()) await this._noteWindowOrder()
    if (onboard) await this.onboard()
    return this
  }

  // Another worker's window counts as the user's until that worker has registered it, a moment after it
  // opens, so only an order that lasts is held against this window.
  async _noteWindowOrder() {
    for (let looks = 0; looks < 4; looks++) {
      if (looks) {
        // The app places its window among those of the space in view; a switch meanwhile puts others below it.
        await this.main.sendBehind().catch(() => {})
        await new Promise((r) => setTimeout(r, 1000))
      }
      const state = await this.main.windowState()
      this.windowsInFront = windowsInFront(state)
      this.openedInFront = !opensBehind(state, new Set(readdirSync(WINDOWS)))
      if (!this.openedInFront) return
    }
  }

  async _windowOnScreen(timeout = 90000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const own = (await mirallWindows()).find((w) => w.pid === this.pid)
      if (own) return own.id
      await new Promise((r) => setTimeout(r, POLL_MS))
    }
    throw new Error(`${this.name}: Mirall window never appeared`)
  }

  // Chromium attaches a renderer's AX tree lazily, so a window can be listed and painted a beat
  // before it answers an AX query (ACTION_NOT_SUPPORTED). Block until it does, so every scenario
  // starts from a window that is known to be drivable.

  moveCursorAway() {
    if (background()) return this.main.park()
    return this.ad(['mouse-move', '--xy', '5,5'], { allowError: true, headed: true })
  }

  // agent-desktop `type` double-emits keystrokes on these React inputs; `set-value`
  // sets the value once and still fires React's onChange (verified). It returns a
  // spurious ACTION_FAILED even on success, so allow the error and verify by read-back.

  async _stopProcess({ hard = false } = {}) {
    const proc = this.proc
    this.proc = null
    this.main?.close()
    this.main = null
    if (!proc?.pid) return
    const exited = new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve()
      proc.once('exit', resolve)
      proc.once('error', resolve)
    })
    if (hard) {
      try { process.kill(-proc.pid, 'SIGKILL') } catch {}
      await exited
      await this._awaitStoreRelease(proc.pid)
      return
    }
    try { process.kill(-proc.pid, 'SIGTERM') } catch {}
    const sigkill = setTimeout(() => { try { process.kill(-proc.pid, 'SIGKILL') } catch {} }, 6000)
    await exited
    clearTimeout(sigkill)
    await this._awaitStoreRelease(proc.pid)
  }

  // The wrapper's `exit` says nothing about the Electron process it spawned, which is still running
  // before-quit at that point. That matters because main's ConfigStore is debounced and flushed on
  // quit, and the flush rewrites the WHOLE config.json from main's in-memory object — window bounds
  // are written as the window closes, so the flush is armed even when the scenario changed nothing.
  // Resolving here while that is in flight lets a caller's edit be silently replaced. Wait until no
  // process holds the store, SIGKILLing the group once more if one is wedged.

  async _awaitStoreRelease(groupPid) {
    if (!storeHeldByApp(this.store)) return
    const deadline = Date.now() + STORE_RELEASE_TIMEOUT_MS
    let escalated = false
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, POLL_MS))
      if (!storeHeldByApp(this.store)) return
      if (!escalated && Date.now() > deadline - STORE_RELEASE_TIMEOUT_MS / 2) {
        escalated = true
        try { process.kill(-groupPid, 'SIGKILL') } catch {}
      }
    }
    throw new Error(`${this.name}: Electron still holds ${this.store} ${STORE_RELEASE_TIMEOUT_MS}ms after exit`)
  }

  // `hard` is for end-of-scenario teardown: the store is deleted right after, so the graceful
  // before-quit (seconds per instance) protects nothing.
  async kill({ hard = false } = {}) {
    await this._stopProcess({ hard })
    // Only now is nothing still writing the store — safe to remove it.
    try {
      rmSync(this.store, { recursive: true, force: true })
      rmSync(this.downloadFolder, { recursive: true, force: true })
    } catch {}
  }

  // Quit this instance's process but KEEP its store + download folder, then boot a
  // fresh process on the SAME store — the returning-user path (no onboarding). This
  // is how restart-recovery scenarios (quit mid-transfer / mid-index → relaunch →
  // resume / recover) are exercised at the UI layer; plain kill() wipes the store and
  // can't. `hard:true` force-quits (SIGKILL) to interrupt an in-flight operation
  // abruptly — a crash rather than a clean shutdown; default is a graceful SIGTERM
  // (faster owner-offline detection for the peer). The agent-desktop session
  // namespace is unchanged, so cross-process refs keep resolving against the fresh
  // window's snapshots. Caller waits for the post-boot content it expects (the space
  // view loads straight into the existing membership — no Welcome screen).
  // Stop this instance's process but KEEP its store + download folder (the offline half of a
  // restart, with a caller-controlled gap). Pair with launch({ onboard:false }) to bring it
  // back AFTER the peer has observed the outage — the offline→online edge that owner-return
  // auto-resume needs (a no-gap relaunch can come back before the peer ever saw it leave).

  async quit({ hard = false } = {}) {
    await this._stopProcess({ hard })
    this.windowId = null
    this.pid = null
  }

  async relaunch({ hard = false } = {}) {
    await this.quit({ hard })
    return this.launch({ onboard: false })
  }

  // A link as the OS hands it to a running app: a second launch on the same store carrying the URL,
  // which the single-instance lock passes to this instance before the second process quits.
  async openDeepLink(url) {
    if (!this.proc) throw new Error(`${this.name}: openDeepLink needs a running instance`)
    const env = { ...process.env, MIRALL_NO_DEVTOOLS: '1', ...(background() ? { MIRALL_FE_BACKGROUND: '1' } : {}) }
    const child = spawn(path.join(REPO, 'node_modules/.bin/electron'), ['.', '--no-updates', '--storage', this.store, url], { cwd: REPO, env, stdio: 'ignore' })
    await new Promise((resolve) => { child.once('exit', resolve); child.once('error', resolve) })
  }
}

export const Instance = withFlows(withAx(InstanceBase))
