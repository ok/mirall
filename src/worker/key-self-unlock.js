// A worker no host started opens its identity by itself: it reads the key from its store and hands
// it to the key wait, the queue identity:unlock uses, so a host's key and the stored one never open
// the identity twice. A store with no item ends the attempt, because only a host's key can put one
// there. A store that is locked or not answering yet is asked again, at a growing interval: a
// service starts before the login that unlocks a Linux keyring, and every read of a locked one may
// put a prompt on the user's screen.
import { KEY_STORE_STATE } from '../shared/core/key-store.js'

const FIRST_RETRY_MS = 2000
const MAX_RETRY_MS = 60_000

/**
 * @param {{
 *   store: Pick<import('../shared/core/key-store.js').KeyStore, 'read'>,
 *   unlock: (key: import('./key-wait.js').HandedKey) => Promise<void>,
 *   waiting: () => boolean,
 *   log: { warn: (line: string) => void },
 *   firstRetryMs?: number, maxRetryMs?: number,
 *   setTimer?: (fn: () => void, ms: number) => unknown, clearTimer?: (timer: any) => void,
 * }} deps
 */
export function startSelfUnlock({
  store, unlock, waiting, log, firstRetryMs = FIRST_RETRY_MS, maxRetryMs = MAX_RETRY_MS,
  setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  let stopped = false
  /** @type {any} */
  let timer = null
  let delay = firstRetryMs
  let saidWaiting = false

  async function attempt() {
    timer = null
    if (stopped || !waiting()) return
    const found = await store.read()
    if (stopped || !waiting()) return
    if (found.kek) {
      try {
        await unlock({ kek: found.kek, relaySeed: null })
      } catch (err) {
        log.warn('identity: the stored key did not open the identity: ' + (err?.code ?? err?.message ?? err))
      }
      return
    }
    if (found.state === KEY_STORE_STATE.MISSING) {
      log.warn('identity: no stored key, waiting for the app to hand one over')
      return
    }
    if (!saidWaiting) {
      saidWaiting = true
      log.warn(`identity: the system store is ${found.state === KEY_STORE_STATE.LOCKED ? 'locked' : 'not answering'}, asking again until it opens`)
    }
    timer = setTimer(() => { void attempt() }, delay)
    timer?.unref?.()
    delay = Math.min(delay * 2, maxRetryMs)
  }

  const first = attempt()
  return {
    /** Settles once the first read has been acted on. */
    first,
    stop() {
      stopped = true
      if (timer) clearTimer(timer)
      timer = null
    },
  }
}
