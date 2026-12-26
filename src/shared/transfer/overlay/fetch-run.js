// One overlay fetch: the gate bracket both producers hold a slot through (runGatedFetch), and the
// one vendor call both make while holding it (callVendor). What differs (where the bytes go, what a
// settle means durably, who owns the row, which outcome closes the diag) stays with the caller.
//
// `attempted` is true once a chunk scheduler ran — i.e. onEnd fired — which is what separates "a
// holder was asked and the transfer died" (a give-up worth a WARN) from "no holder was ever
// reachable" (a benign retry-next-tick).
//
// Imports nothing that only loads under Bare, so test/unit drives the diag and the bracket directly.
import { makeProgressTicker } from '../progress-ticker.js'
import { countDownloaded, progressCounter } from '../transfer-rates.js'
import { createLogger } from '../../core/logger.js'
import { DELIBERATE_STOPS, FETCH_OUTCOME } from './fetch-outcome.js'
import { acquireAsk, acquireFetchSlot } from './fetch-gate.js'

const log = createLogger('overlay-fetch')

// The engine's own idle timeout: a fetch it ended after this long without a byte was never answered.
const UNANSWERED_MS = 30_000

// Download instrumentation: logs fetch start, throttled mid-download progress (every 5s), the
// scheduler's terminal reason (timeout vs complete, with bytes/chunks transferred), and the final
// outcome — so a stalled large-file transfer reveals exactly where and why it stopped.
//
// finish(outcome): a member of FETCH_OUTCOME. 'done' on success; a deliberate stop (a pause, a
// cancel, a supersede, no holder, a republish park) is normal control flow and logs at debug — NOT
// a WARN "gave up", which would make a user pausing a download read as a failure. Only a genuine
// give-up ('failed' — timeout / stall / no live holder / hash mismatch) warrants the WARN. An
// outcome outside the vocabulary (caller bug) is fail-safe: it WARNs rather than silently logging
// at debug.
export function makeFetchDiag(label, relPath, total, contentHash) {
  const t0 = Date.now()
  let lastLog = 0
  let lastBytes = 0
  log.info(`${label} start:`, relPath, `size=${total}`, `hash=${(contentHash || '').slice(0, 12)}`)
  return {
    onProgress(bytes) {
      lastBytes = bytes
      const now = Date.now()
      if (now - lastLog < 5000) return
      lastLog = now
      const elapsed = (now - t0) / 1000
      const pct = total ? Math.floor((bytes / total) * 100) : 0
      const rate = elapsed > 0 ? (bytes / elapsed / 1048576).toFixed(1) : '0'
      log.info(`${label} progress:`, relPath, `${bytes}/${total} (${pct}%)`, `${rate} MB/s`, `elapsed=${elapsed.toFixed(0)}s`)
    },
    onEnd(info) {
      log.info(`${label} scheduler end:`, relPath, info.reason,
        `${info.receivedBytes}/${info.totalBytes} bytes`,
        `chunks ${info.totalChunks - info.chunksRemaining}/${info.totalChunks}`,
        `peers=${info.peers}`, `elapsed=${(info.elapsedMs / 1000).toFixed(0)}s`)
    },
    finish(outcome) {
      const elapsed = ((Date.now() - t0) / 1000).toFixed(0)
      if (outcome === FETCH_OUTCOME.DONE) {
        log.info(`${label} done:`, relPath, `${total} bytes in ${elapsed}s`)
      } else if (DELIBERATE_STOPS.has(outcome)) {
        log.debug(`${label} ${outcome}:`, relPath, `at ${lastBytes}/${total} bytes after ${elapsed}s`)
      } else {
        const tag = outcome !== FETCH_OUTCOME.FAILED ? ` [outcome='${outcome}']` : ''
        log.warn(`${label} INCOMPLETE:`, relPath, `gave up after ${elapsed}s at ${lastBytes}/${total} bytes${tag}`)
      }
    },
  }
}

// The ticker, the diag, and the three callbacks that wire them together: everything built around
// the vendor call.
function makeFetchInstruments({ label, relPath, size = 0, contentHash = null, onProgress, onVerify, onTick }) {
  const ticker = makeProgressTicker(size, onProgress)
  const diag = makeFetchDiag(label, relPath, size, contentHash)
  const meter = progressCounter(countDownloaded)
  return {
    diag,
    callbacks: {
      onProgress: (b) => { ticker.pushTo(b); diag.onProgress(b); meter(b); onTick?.() },
      onVerify,
      onEnd: diag.onEnd,
    },
  }
}

// The gated half every producer runs: a slot on its lane, room in the holder's ask budget when
// `holder` names one, then a re-check of whatever the wait may
// have changed (it is unbounded, and a drained gate resumes waiters with a no-op release), then the
// producer's own fetch and settle while the slot is held. The re-check runs between the two waits as
// well, so a stopped fetch never waits for the holder. The bracket owns the slot, so it releases
// it on every exit, a `wait` that throws included, and a throw from any hook reaches the caller
// unchanged. Everything else (the claim, the in-flight marker, the abort and the fault policy) stays
// with each producer, inside `holding`.
/** @import { Ask } from './ask-budget.js' */
/**
 * @template T
 * @param {{
 *   size?: number,
 *   holder?: string | null,
 *   express?: boolean,
 *   owner?: string | null,
 *   onQueued?: (() => void) | null,
 *   wait?: <W>(acquire: () => Promise<W>) => Promise<W>,
 *   recheck: () => string | null,
 *   abandon: (reason: string) => T | Promise<T>,
 *   holding: (ask: Ask | null) => Promise<T>,
 * }} task
 * @returns {Promise<T>}
 */
export async function runGatedFetch({ size, holder = null, express = false, owner = null, onQueued = null, wait = (acquire) => acquire(), recheck, abandon, holding }) {
  /** @type {Promise<() => void> | null} */
  let slot = null
  let release
  try {
    release = await wait(() => (slot = acquireFetchSlot({ size, express, owner, onQueued })))
  } catch (err) {
    // Whenever the gate admits it: a wait can throw while the slot is still queued.
    slot?.then((free) => free(), () => {})
    throw err
  }
  /** @type {Ask | Promise<Ask | null> | null} */
  let asking = null
  try {
    let reason = recheck()
    if (!reason && holder) {
      asking = acquireAsk(holder, { size, express, owner, onQueued })
      if (asking instanceof Promise) {
        const parked = asking
        asking = await wait(() => parked)
        reason = recheck()
      }
    }
    if (reason) return await abandon(reason)
    return await holding(/** @type {Ask | null} */ (asking))
  } finally {
    // Settled by the vendor call already, unless the fetch never got that far.
    Promise.resolve(asking).then((ask) => ask?.settle({ asked: false }))
    release()
  }
}

// The vendor call both producers make inside their `holding`. It never throws: a rejection comes
// back as `err`, the very value the vendor rejected with, so a frozen or primitive fault reaches the
// caller's fault policy unchanged; a nullish rejection reads as no result. The diag comes back open
// on every path, because which outcome closes it is the caller's verdict. Every option but the
// instruments' own is the vendor's, passed through as given.
//
// `ask` is the holder's permit for the request: it hears the first bytes and how the fetch ended. A
// probe the holder left unanswered was one too many rather than a dead holder, so the file is asked
// for once more at the pace that taught.
/**
 * @template R
 * @param {{ fetchFile: (contentHash: string, opts: object) => Promise<R> }} vendor
 * @param {string} contentHash
 * @param {{
 *   label?: string,
 *   relPath: string,
 *   size?: number,
 *   ownerKey?: string,
 *   destPath?: string,
 *   finalPath?: string,
 *   parentMustExist?: boolean,
 *   expectTarget?: string | null,
 *   by?: string,
 *   onProgress?: (progress: { bytes: number, total: number, speed: number, eta: number | null }) => void,
 *   onVerify?: (fraction: number, recovered?: number) => void,
 *   onTick?: () => void,
 *   ask?: Ask | null,
 * }} opts
 * @returns {Promise<{ res: R | null, err: Error | null, attempted: boolean, diag: ReturnType<typeof makeFetchDiag> }>}
 *   `res` is what the vendor resolved with, or null when it rejected; `err` is the rejection value
 *   itself (typed Error, though a vendor may reject with a primitive), or null when it resolved;
 *   `attempted` is whether a chunk scheduler ran; `diag` is open for the caller to close.
 */
export async function callVendor(vendor, contentHash, { label, relPath, onProgress, onVerify, onTick, ask = null, ...request }) {
  const { diag, callbacks } = makeFetchInstruments({ label, relPath, size: request.size, contentHash, onProgress, onVerify, onTick })
  const call = (permit) => askVendor(vendor, contentHash, request, callbacks, permit)
  const first = await call(ask)
  const permit = first.probeRefused ? await ask?.again() : null
  const { res, err, attempted } = permit ? await call(permit) : first
  return { res, err, attempted: attempted || first.attempted, diag }
}

async function askVendor(vendor, contentHash, request, callbacks, ask) {
  let ended = null
  let answered = false
  const noteBytes = (bytes) => {
    answered = true
    ask?.received(bytes)
  }
  let res = null
  let err = null
  try {
    res = await vendor.fetchFile(contentHash, {
      ...request,
      ...(ask?.timeout ? { timeout: ask.timeout } : {}),
      ...callbacks,
      onProgress: (bytes) => { noteBytes(bytes); callbacks.onProgress(bytes) },
      onEnd: (info) => { ended = info; callbacks.onEnd(info) },
    })
  } catch (thrown) { err = thrown }
  // An empty file lands without ever reporting progress.
  if (ended?.ok && !answered) noteBytes(0)
  const refused = !!ended && !answered && !err && ended.elapsedMs >= (ask?.timeout ?? UNANSWERED_MS)
  ask?.settle({ asked: !!ended, refused })
  return { res, err, attempted: !!ended, probeRefused: refused && !!ask?.timeout }
}
