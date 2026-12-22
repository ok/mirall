// The owner changed only the spelling of a name: its letter case, or how an accent is encoded. The
// catalog then lists a new path and drops the old one, while a disk that folds the two (macOS,
// Windows) holds one file under both. Reconciled one by one, the new row would adopt the file and the
// old row's deletion would remove it. So the claim moves to the new path before the walk, and the file
// takes the new spelling. On a disk that tells them apart the new path is not there, and nothing here
// applies.
import path from 'bare-path'
import fs from 'bare-fs'
import { createLogger } from '../core/logger.js'
import { entryRef } from '../contract/entry-ref.js'
import { getVerifiedRecord, markVerified } from '../transfer/files.js'
import { fingerprintMatches } from '../transfer/verified-copy.js'
import { pathFromMount } from './path-guard.js'
import { mirrorKey } from './mirror-policy.js'

const log = createLogger('mirror-case-rename')

const fold = (key) => key.normalize('NFC').toLowerCase()

// Owned paths the catalog no longer lists, paired with the one new path that differs in spelling only.
/** @param {Set<string>} synced @param {Iterable<string>} listed @returns {[string, string][]} */
export function spellingRenames(synced, listed) {
  const paths = new Set(listed)
  const gone = new Map()
  for (const ownerKey of synced) if (!paths.has(ownerKey)) gone.set(fold(ownerKey), ownerKey)
  if (gone.size === 0) return []
  const pairs = []
  for (const ownerKey of paths) {
    const from = synced.has(ownerKey) ? undefined : gone.get(fold(ownerKey))
    if (from === undefined) continue
    pairs.push([from, ownerKey])
    gone.delete(fold(ownerKey))
  }
  return pairs
}

// Only a complete listing says a path was renamed: one missing from a partial listing may still be
// there.
/** @param {{ spaceId: string, shareId: string, mountPath: string, renamedPaths?: Record<string, string> }} mount */
export async function followSpellingRenames(mount, listed, { complete, synced, state, stopped }) {
  if (!complete) return
  for (const [from, to] of spellingRenames(synced, listed)) {
    if (stopped()) return
    // A copy kept under another name (a file of the user's held the natural one) is left to the walk.
    if (mount.renamedPaths?.[from] || mount.renamedPaths?.[to]) continue
    try {
      const onDisk = await oneFile(mount.mountPath, from, to)
      if (stopped()) return
      if (onDisk) await moveClaim(mount, from, to, onDisk, { synced, state })
    } catch (err) {
      log.debug('could not follow a renamed spelling:', from, '-', err.message)
    }
  }
}

// The file both spellings name, or null when they are not one file.
async function oneFile(mountPath, from, to) {
  try {
    const old = await fs.promises.lstat(pathFromMount(mountPath, from))
    const now = await fs.promises.lstat(pathFromMount(mountPath, to))
    const same = old.isFile() && Number(old.ino) === Number(now.ino) && old.size === now.size && old.mtimeMs === now.mtimeMs
    return same ? old : null
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

// The landing record moves with the claim, and vouches for the file only if it did before: a copy the
// user edited still differs from it and is kept as a conflicted copy.
async function moveClaim(mount, from, to, onDisk, { synced, state }) {
  const key = mirrorKey(mount.spaceId, mount.shareId)
  await respell(mount.mountPath, from, to)
  state.forgetSynced(key, synced, from)
  state.recordSynced(key, synced, to)
  const rec = await getVerifiedRecord(mount.spaceId, entryRef(mount.shareId, from))
  if (!rec?.hash || rec.local !== from) return
  const untouched = fingerprintMatches(rec, onDisk, undefined, { expectLocal: from })
  await markVerified(mount.spaceId, entryRef(mount.shareId, to), rec.hash, { local: to, stat: untouched ? onDisk : null })
}

// Folder by folder, then the file. A rename the system refuses (a folder in use on Windows) leaves
// the old spelling, which opens the same file.
async function respell(mountPath, from, to) {
  const old = from.split('/')
  const now = to.split('/')
  let dir = mountPath
  for (let i = 0; i < now.length; i++) {
    const target = pathFromMount(dir, now[i])
    if (old[i] !== now[i]) {
      try { await fs.promises.rename(path.join(dir, old[i]), target) } catch (err) {
        log.debug('a renamed spelling was not applied on disk:', to, '-', err.message)
      }
    }
    dir = target
  }
}
