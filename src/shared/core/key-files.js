// The worker's side of the key files main does not own. Those that need no rewriting move into the
// store directory once the store exists: the organization record and the instance key, left beside
// the store by a release before 1.16 or by a fresh start (identity-set-aside.js). A rename on one file
// system is atomic; when both places hold a file, writers already used the one inside, so the copy
// beside is stale and goes.
import fs from 'bare-fs'
import path from 'bare-path'
import { SECRET_FILE, STORE_MARKER, resolveSecretFile } from '../contract/secret-files.js'
import { isSealedRelaySeed, openRelaySeed } from './relay-seed.js'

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

// The relay member seed, read here once main has sealed it (relay-secret.js); null for a vault only
// main can open, whose seed main hands over with the key instead, or for one that does not open.
export function readRelaySeed(storagePath, kekHex, log) {
  const file = resolveSecretFile(storagePath, SECRET_FILE.RELAY_TICKET, { join: path.join, dirname: path.dirname, exists: fs.existsSync })
  try {
    if (!fs.existsSync(file)) return null
    const raw = fs.readFileSync(file)
    return isSealedRelaySeed(raw) ? openRelaySeed(raw, kekHex) : null
  } catch (err) {
    log?.warn('relay: could not read the member seed:', err?.message ?? err)
    return null
  }
}
