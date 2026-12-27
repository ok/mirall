import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { WORK } from './paths.mjs'

// The one pasteboard every worker and the user share.
const env = { ...process.env, LC_ALL: 'en_US.UTF-8' }
export const readClipboard = () => execFileSync('pbpaste', { encoding: 'utf8', env })
export const writeClipboard = (text) => { execFileSync('pbcopy', { input: text, env }) }

const LOCK = path.join(WORK, 'clipboard.lock')

function alive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

// One copy at a time across workers. A lock whose holder died is taken over.
export async function withClipboard(fn, lock = LOCK) {
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' })
      break
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      let holder = NaN
      try { holder = Number(readFileSync(lock, 'utf8')) } catch {}
      // An empty file is a holder between creating the lock and signing it.
      if (holder && !alive(holder)) rmSync(lock, { force: true })
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  try { return await fn() } finally { rmSync(lock, { force: true }) }
}
