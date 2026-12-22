// @ts-check
// The identity's key, handed over by a client of a worker that waits for it or is locked by one that
// could not open the identity (key-wait.js). Only the host may hand it over. Neither the key nor the relay seed is logged, echoed
// or put in an error: the router logs a failure's message and fields, so every refusal here is a
// fixed sentence.
//
// The host also says when the key is no longer to be kept for a start without it. A worker that
// keeps none removes the one its build's login service left, through a store opened for that removal
// alone (`removalStore`): the service can be turned off while the app runs a back end of its own,
// and the key must not outlive it. A worker with neither has nothing to remove and answers so.
//
// The stored key can be the only one that opens the identity: a host whose own key could not be read
// mints another, and the identity opens from the stored one without it. So it goes only once a host
// has shown the key it will hand over next, by opening the identity with it or by naming it here,
// and an identity open under another key is sealed under the host's first.

/** @import { WorkerIpc } from '../../shared/core/ipc.js' */
/** @import { HandedKey } from '../key-wait.js' */
/** @import { KeyStore } from '../../shared/core/key-store.js' */
import { requireHost } from '../../shared/core/client-trust.js'
import { isKeyHex } from '../../shared/core/unlock-provider.js'
import { AppError } from '../../shared/core/errors.js'
import { CODES } from '../../shared/contract/errors.js'

/**
 * @param {WorkerIpc} ipc
 * @param {{ unlock: (key: HandedKey) => Promise<void>, keyInUse: () => string | null, rekey: (kek: string) => Promise<void>, keyStore: KeyStore | null, removalStore?: () => Promise<KeyStore | null> | null, log: { warn: (line: string) => void } }} deps
 */
export function registerIdentityUnlock(ipc, { unlock, keyInUse, rekey, keyStore, removalStore = () => null, log }) {
  /** @type {string | null} */
  let shown = null

  ipc.handle('identity:unlock', async ({ kek, relaySeed }, ctx) => {
    requireHost(ctx.client, 'only the host may unlock the identity')
    if (!isKeyHex(kek)) throw new AppError(CODES.INVALID_ARGUMENT, 'kek must be 64 lowercase hex characters')
    if (relaySeed != null && !isKeyHex(relaySeed)) throw new AppError(CODES.INVALID_ARGUMENT, 'relaySeed must be 64 lowercase hex characters')
    await unlock({ kek, relaySeed: relaySeed ?? null })
    shown = kek
    return { ok: true }
  })

  ipc.handle('identity:forget-key', async ({ kek }, ctx) => {
    requireHost(ctx.client, 'only the host may have the stored key removed')
    if (kek != null && !isKeyHex(kek)) throw new AppError(CODES.INVALID_ARGUMENT, 'kek must be 64 lowercase hex characters')
    const store = keyStore ?? await removalStore()
    if (!store) return { removed: false }
    const hostKey = kek ?? shown
    const inUse = keyInUse()
    if (!inUse || !hostKey) {
      log.warn('identity: the stored key was kept: ' + (inUse ? 'no host has shown its own' : 'the identity is not open'))
      return { removed: false }
    }
    if (hostKey !== inUse) await rekey(hostKey)
    const gone = await store.remove()
    if (!gone.removed) log.warn(`identity: the stored key was not removed (${gone.state}): ${gone.reason}`)
    return { removed: gone.removed }
  })
}
