// Moves key files that need no rewriting into the store directory once the store exists: the
// organization record and the instance key, left beside the store by a release before 1.16 or by a
// fresh start (identity-set-aside.js). A rename on one file system is atomic; when both places hold a
// file, writers already used the one inside, so the copy beside is stale and goes.
import fs from 'bare-fs'
import path from 'bare-path'
import { SECRET_FILE, STORE_MARKER } from '../contract/secret-files.js'

const MOVED_AS_IS = [SECRET_FILE.MANAGED, SECRET_FILE.INSTANCE]

export function moveKeyFilesIntoStore(storagePath) {
  if (!fs.existsSync(path.join(storagePath, STORE_MARKER))) return
  for (const name of MOVED_AS_IS) {
    const inside = path.join(storagePath, name)
    const beside = path.join(path.dirname(storagePath), name)
    if (!fs.existsSync(beside)) continue
    if (fs.existsSync(inside)) fs.rmSync(beside, { force: true })
    else fs.renameSync(beside, inside)
  }
}
