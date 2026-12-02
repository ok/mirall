// Where the flow and Bare runners put a suite's temp folders. On Windows the system's own temp
// folder is under the user's AppData, which the app refuses as a mount root (USER_SYSTEM_FOLDERS in
// src/shared/folders/path-keys.js), so every test that mounts a temp folder is refused there. The
// runners point the temp folder at the drive root instead; every other system keeps its own.
import { mkdirSync, rmSync, rmdirSync } from 'fs'
import path from 'path'

/**
 * @param {{ platform: string, env: Record<string, string | undefined> }} system
 * @returns {string | null} the folder every run's own folder goes under, or null where the
 *   system's own temp folder serves
 */
export function testTempRoot({ platform, env }) {
  if (platform !== 'win32') return null
  return path.win32.join((env.SystemDrive || 'C:') + '\\', 'mirall-test-tmp')
}

// One folder per run, so a run can take down what its tests left behind without touching a run
// beside it. Nothing cleans the drive root the way a system cleans its temp folder, and a suite
// leaves hundreds of dirs. `env` holds the variables a Windows process reads its temp folder from,
// for the runner and for whatever it starts; it is empty where nothing changes.
/**
 * @param {{ root?: string | null, pid?: number, now?: number }} [run]
 * @returns {{ env: Record<string, string>, dispose: () => void }}
 */
export function openTestTemp({ root = testTempRoot({ platform: process.platform, env: process.env }), pid = process.pid, now = Date.now() } = {}) {
  if (!root) return { env: {}, dispose: () => {} }
  const dir = path.join(root, `run-${pid}-${now.toString(16)}`)
  mkdirSync(dir, { recursive: true })
  return {
    env: { TEMP: dir, TMP: dir },
    // Best effort, and synchronous so it can run as the process leaves: a file a dying worker still
    // holds stays, and so does the root while another run has a folder in it.
    dispose: () => {
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
      try { rmdirSync(root) } catch {}
    },
  }
}
