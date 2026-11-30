import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { scaled } from './timing.js'
import { tmpPath } from './tmp.js'
import { waitFor } from './poll.js'

// Recursive on-disk byte total of a directory (shared by the store-growth/disk
// assertions across flow tests).
export function dirSize(dir) {
  let total = 0
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    try {
      if (e.isDirectory()) total += dirSize(p)
      else if (e.isFile()) total += fs.statSync(p).size
    } catch {}
  }
  return total
}

export function writeTmpFile(bytes, t) {
  const p = tmpPath('mirall-src') + '.bin'
  fs.writeFileSync(p, bytes)
  if (t) t.teardown(() => { try { fs.rmSync(p) } catch {} })
  return p
}

// A file of `bytes` zeros that takes no disk to write, while a reader still gets every byte of it.
// Extending an empty file leaves a hole on APFS and ext4; NTFS allocates the whole length unless the
// file is marked sparse first.
export function sparseFile(dir, name, bytes) {
  const p = path.join(dir, name)
  fs.closeSync(fs.openSync(p, 'w'))
  if (process.platform === 'win32') {
    const fsutil = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'fsutil.exe')
    execFileSync(fsutil, ['sparse', 'setflag', p], { stdio: 'ignore', windowsHide: true })
  }
  fs.truncateSync(p, bytes)
  return p
}

// Whether the volume holding `dir` has `bytes` free, with the numbers a skip prints. A download is
// refused up front unless its whole size fits, on every system, and on NTFS its partial file then
// takes that space for real.
export function roomFor(dir, bytes) {
  const { bavail, bsize } = fs.statfsSync(dir)
  const free = bavail * bsize
  const gb = (n) => (n / (1024 * 1024 * 1024)).toFixed(1) + ' GB'
  return { fits: free >= bytes, text: `needs ${gb(bytes)} free on the volume of ${dir}, which has ${gb(free)}` }
}

export function mkTmpDir(t) {
  const d = tmpPath('mirall-dir')
  fs.mkdirSync(d, { recursive: true })
  if (t) t.teardown(() => { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} })
  return d
}

// A peer's storage path, nested one level like production (<userData>/app-storage). identity.enc
// and space-keys.enc are written to dirname(storage), so a flat tmp dir would put every peer's
// in the SHARED tmp root — where two peers with different KEKs collide on one envelope and the
// second fails to boot with "space-keys: unlock failed".
export function mkStoreDir(t) {
  return path.join(mkTmpDir(t), 'app-storage')
}

export function patternedBytes(n, seed = 7) {
  const b = Buffer.alloc(n)
  for (let i = 0; i < n; i++) b[i] = (i * seed + 13) & 0xff
  return b
}

// Poll until a path exists (present=true) or is gone (present=false). Folder
// flow tests inject fs events, then wait for the mirror's tick to land/remove a
// file on disk — there's no completion event for "the tick ran", so we poll.
export async function waitForFile(p, { present = true, ms = 90000, every = 500 } = {}) {
  const deadline = scaled(ms)
  const start = Date.now()
  for (;;) {
    if (fs.existsSync(p) === present) return
    if (Date.now() - start > deadline) {
      throw new Error(`timeout waiting for ${p} present=${present} after ${deadline}ms (actually present=${fs.existsSync(p)})`)
    }
    await new Promise((r) => setTimeout(r, every))
  }
}

// Resolves once `file` is exactly `want` bytes. A file a mirror or download lands is renamed into
// place whole, so reaching the size is the landing.
export async function waitForSize(file, want, { ms = 60000, every = 200 } = {}) {
  const reached = () => { try { return fs.statSync(file).size === want } catch { return false } }
  await waitFor(reached, ms, { interval: every, label: `${file} to reach ${want} bytes` })
}
