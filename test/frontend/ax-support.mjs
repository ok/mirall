// Module-scope helpers the three halves of Instance share: the agent-desktop client, the AX tree
// walkers, the retry policy and the window filter. They live here because all three files need
// them and none of the three owns them.
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { ad } from './agent.mjs'
import { WORK } from './paths.mjs'

export const REPO = path.resolve(import.meta.dirname, '../..')

// One empty file per window any worker opened this run, named by its media source id, so a worker can
// tell another worker's windows from the user's.
export const WINDOWS = path.join(WORK, 'windows')

// `electron-forge start` runs unbranded, so our dev windows surface under
// app_name "Electron" (real Electron apps like Signal/Keet report their
// productName). We deliberately do NOT match on `title`: list-windows fills
// `title` from CGWindow's kCGWindowName, which is only populated when the
// caller holds Screen Recording permission — without it the title falls back
// to the owner name ("Electron"), not the document title ("Mirall"), and the
// whole suite stalls for 90s per launch waiting for a window that never
// matches. Snapshots only need Accessibility, so keying off app_name alone
// drops that second, fragile permission dependency. Native NSOpenPanel /
// NSSavePanel sheets share our pid and app_name but carry their own titles, so
// exclude them by title to keep pid-based re-resolution on the main window.
export const NATIVE_PANEL_TITLES = new Set(['Open', 'Save'])

// Which driver reads and clicks: 'chromium' asks the page over the main-process channel; 'agent-desktop'
// goes through the macOS accessibility API, one process per command. Foreground mode acts as a user
// at the desktop, which only agent-desktop can.
const DRIVERS = ['chromium', 'agent-desktop']
const DEFAULT_DRIVER = 'chromium'
export function driver() {
  const name = background() ? process.env.FE_DRIVER || DEFAULT_DRIVER : 'agent-desktop'
  if (!DRIVERS.includes(name)) throw new Error(`unknown driver "${name}" (${DRIVERS.join(' or ')})`)
  return name
}

// Poll interval for the harness's own wait loops: a sleep between two snapshots, so it only has to
// keep the loop from spinning.
export const POLL_MS = 50

// Attempts (and per-attempt wait) for getting a native Open panel on screen; the
// product is the old single 20s budget, so a lost trigger costs no extra wall
// clock on the happy path. See nativeChoosePath.
export const PANEL_TRIES = 3
export const PANEL_WAIT_MS = 7000

// How long to wait, after the `npx electron-forge` wrapper has exited, for the Electron process it
// spawned to actually let go of the store. The graceful path already allows 6s before SIGKILL, so
// this only has to cover the kernel reaping a killed process.
export const STORE_RELEASE_TIMEOUT_MS = 10000

// True while an Electron process still holds `store`. Electron main carries `--storage <store>` in
// its argv; the helper processes (renderer, GPU, utility) do not, so this matches exactly the one
// process that writes config.json.
export function storeHeldByApp(store) {
  const pattern = `Electron.*${store.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`
  try {
    execFileSync('pgrep', ['-f', pattern], { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

// Background mode (the default) drives every instance while another app stays frontmost: no window
// raise, no global keystroke, no cursor. `--foreground` restores the old behaviour, where the
// harness raises each window and sends real input to the frontmost app.
export const background = () => process.env.FE_MODE !== 'foreground'

// Scoped to our app name: the unscoped inventory times out for as long as Finder's desktop is the
// frontmost app, and the scoped one is several times faster. No running dev instance is an empty
// list, not an error.
export async function electronWindows() {
  const res = await ad(['list-windows', '--app', 'Electron'], { allowError: true })
  if (res.ok) return res.data
  if (res.error?.code === 'APP_NOT_FOUND' || res.error?.code === 'WINDOW_NOT_FOUND') return []
  throw Object.assign(new Error(`agent-desktop list-windows -> ${res.error?.code}: ${res.error?.message}`), { code: res.error?.code, raw: res })
}

export async function mirallWindows() {
  const data = await electronWindows()
  return data
    // `visible` is the property we depend on: helper windows share the pid and answer no AX query.
    .filter((w) => w.app_name === 'Electron' && w.visible === true && !NATIVE_PANEL_TITLES.has(w.title))
    .map((w) => ({ id: w.id, pid: w.pid }))
}
