// The back end's writes to the relay member seed's vault, relay-ticket.enc. It writes the sealed
// form only (core/relay-seed.js). A vault in the form only the app can open is never overwritten:
// the app seals it at its next start, and until then the seed it holds is the one in use.
import fs from 'bare-fs'
import path from 'bare-path'
import { SECRET_FILE, placeSecretFile } from '../contract/secret-files.js'
import { CODES } from '../contract/errors.js'
import { AppError } from '../core/errors.js'
import { isSealedRelaySeed, sealRelaySeed } from '../core/relay-seed.js'
import { writeFileAtomic } from '../core/atomic-file.js'

const fsOps = { join: path.join, dirname: path.dirname, exists: fs.existsSync }

/** @param {string} storagePath @param {string} seedHex @param {string | null | undefined} kekHex */
export async function storeRelaySeed(storagePath, seedHex, kekHex) {
  const place = placeSecretFile(storagePath, SECRET_FILE.RELAY_TICKET, fsOps)
  if (place.exists && !isSealedRelaySeed(fs.readFileSync(place.file))) {
    throw new AppError(CODES.RELAY_SEED_NEEDS_APP, 'the stored relay secret is in a form only the Mirall app can open; open Mirall once, then try again')
  }
  await writeFileAtomic(place.file, sealRelaySeed(seedHex, kekHex ?? ''))
}

/** @param {string} storagePath */
export function clearRelaySeed(storagePath) {
  fs.rmSync(path.join(storagePath, SECRET_FILE.RELAY_TICKET), { force: true })
  fs.rmSync(path.join(path.dirname(storagePath), SECRET_FILE.RELAY_TICKET), { force: true })
}
