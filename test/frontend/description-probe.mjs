import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { ad } from './agent.mjs'
import { electronWindows, POLL_MS } from './ax-support.mjs'
import { findNode } from './tree.mjs'
import { workDir } from './paths.mjs'

export const PROBE_NAME = 'Probe button'
export const PROBE_DESCRIPTION = 'Probe description'

const APPEAR_TIMEOUT_MS = 30000
// The description can reach the tree a moment after the button does.
const DESCRIBE_TIMEOUT_MS = 3000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// null while the button is not in the tree, which says nothing about agent-desktop yet.
export function readsDescription(tree) {
  const button = findNode(tree, { role: 'button', name: PROBE_NAME })
  return button && button.description.includes(PROBE_DESCRIPTION)
}

async function readProbe(pid) {
  const win = (await electronWindows()).find((w) => w.pid === pid && w.visible === true)
  if (!win) return null
  const res = await ad(['snapshot', '--app', 'Electron', '--window-id', win.id], { allowError: true })
  return res.ok ? readsDescription(res.data.tree) : null
}

// Whether the agent-desktop on PATH reads aria-describedby from a button. Asked of a real window
// because the version cannot tell: a patched build reports the same number as the release it is
// built from.
export async function agentDesktopReadsDescriptions() {
  // The binary itself, not the .bin wrapper: the window is found by this process's pid.
  const electron = createRequire(import.meta.url)('electron')
  const app = path.join(import.meta.dirname, 'description-probe-app.cjs')
  const args = [app, PROBE_NAME, PROBE_DESCRIPTION, workDir('description-probe-')]
  if (process.platform === 'darwin') args.push('-ApplePersistenceIgnoreState', 'YES')
  const proc = spawn(electron, args, { detached: true, stdio: 'ignore' })
  const exited = new Promise((resolve) => { proc.once('exit', resolve); proc.once('error', resolve) })
  try {
    let deadline = Date.now() + APPEAR_TIMEOUT_MS
    let seen = false
    while (Date.now() < deadline) {
      const reads = await readProbe(proc.pid)
      if (reads) return true
      if (reads === false && !seen) {
        seen = true
        deadline = Date.now() + DESCRIBE_TIMEOUT_MS
      }
      await sleep(POLL_MS)
    }
    if (seen) return false
    throw new Error('the harness check window never became readable through agent-desktop (is the screen locked?)')
  } finally {
    try { process.kill(-proc.pid, 'SIGKILL') } catch {}
    await exited
  }
}
