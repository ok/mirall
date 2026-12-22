import fs from 'bare-fs'
import path from 'bare-path'
import { SECRET_FILE } from '../contract/secret-files.js'
import { RESTORE_HOLD_FILE } from './restore-hold.js'
import { TWIN_STOP_FILE } from './twin-stop.js'
import { BACKUP_STATE_FILE } from '../storage/backup/backup-state.js'

// Moving a locked identity out of the way: the store and the files that belong to it (its
// envelopes, a restore's hold, the stop for another computer that runs it, and the backup's record
// of its key) go into a dated folder beside the store, so the next boot is a fresh install and
// nothing is deleted — the backup's key, found later, still opens the set-aside copy. The store
// directory itself stays (the data-dir tripwire guards it); only its entries move. The KEK, in
// either form, the relay seed and the instance key stay with the device: the next identity is
// sealed under the same KEK, the relay seed belongs to no identity, and the instance key names this
// computer to its organization. One found inside the store moves beside it, where readers look
// next: the emptied store has no CORESTORE, and hypercore-storage moves every entry it does not
// know out of such a directory into db/ when the store next opens. A stale copy already beside goes
// into the folder, so nothing is deleted. All or nothing: a move that fails part-way is undone, so
// no folder ever holds half an identity.
const DEVICE_FILES = new Set([SECRET_FILE.KEK, SECRET_FILE.KEK_FILE, SECRET_FILE.RELAY_TICKET, SECRET_FILE.INSTANCE])
const IDENTITY_FILES = [SECRET_FILE.IDENTITY, SECRET_FILE.SPACE_KEYS, SECRET_FILE.MANAGED, RESTORE_HOLD_FILE, TWIN_STOP_FILE, BACKUP_STATE_FILE]

function stamp(date) {
  return date.toISOString().replace(/\.\d+Z$/, '').replace(/:/g, '-')
}

function freeFolder(dataDir, date) {
  const base = path.join(dataDir, `app-storage.locked-${stamp(date)}`)
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`
    if (!fs.existsSync(candidate)) return candidate
  }
}

function deviceFileMoves(dataDir, from, name, folder) {
  const beside = path.join(dataDir, name)
  const stale = fs.existsSync(beside) ? [[beside, path.join(folder, `beside-${name}`)]] : []
  return [...stale, [from, beside]]
}

function plannedMoves(storagePath, folder) {
  const dataDir = path.dirname(storagePath)
  const entries = fs.readdirSync(storagePath)
  const moves = entries
    .filter((entry) => !DEVICE_FILES.has(entry))
    .map((entry) => [path.join(storagePath, entry), path.join(folder, entry)])
  const inside = new Set(moves.map(([, to]) => path.basename(to)))
  for (const name of entries.filter((entry) => DEVICE_FILES.has(entry))) {
    moves.push(...deviceFileMoves(dataDir, path.join(storagePath, name), name, folder))
  }
  for (const name of IDENTITY_FILES) {
    const beside = path.join(dataDir, name)
    if (fs.existsSync(beside)) moves.push([beside, path.join(folder, inside.has(name) ? `beside-${name}` : name)])
  }
  return moves
}

/** @internal `rename` is a test seam: production always moves with bare-fs. */
export function setAsideLockedData(storagePath, { now = new Date(), rename = fs.renameSync } = {}) {
  const folder = freeFolder(path.dirname(storagePath), now)
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  const done = []
  try {
    for (const [from, to] of plannedMoves(storagePath, folder)) {
      rename(from, to)
      done.push([from, to])
    }
  } catch (err) {
    const stranded = []
    for (const [from, to] of done.reverse()) {
      try { fs.renameSync(to, from) } catch { stranded.push(to) }
    }
    if (stranded.length) {
      err.message += `; could not move back, still in ${folder}: ${stranded.map((p) => path.basename(p)).join(', ')}`
    } else {
      fs.rmdirSync(folder)
    }
    throw err
  }
  return folder
}
