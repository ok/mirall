// Which restored copy of the data this store is: a random id put into the store a backup is rebuilt
// into, or null for a store that was never restored. A record of something on this computer's disk
// carries the id it was made under, so one the backup brought from another computer, or from before
// the disk was replaced, is told from one made here. Each restore writes a new id.
import fs from 'bare-fs'
import path from 'bare-path'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'

const RESTORE_MARK_FILE = 'restore-mark'

/** @param {string} storeDir */
export function writeRestoreMark(storeDir) {
  fs.writeFileSync(path.join(storeDir, RESTORE_MARK_FILE), b4a.toString(crypto.randomBytes(16), 'hex'), { mode: 0o600 })
}

/** @param {string} storeDir @returns {string | null} */
export function readRestoreMark(storeDir) {
  const file = path.join(storeDir, RESTORE_MARK_FILE)
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
}
