// The whole-file hash of a receive, advanced over the contiguous received prefix without blocking
// the worker loop, and the rebuild of a same-size partial's received set when there is no journal.

import { hashChunk, createStreamingHasher } from '../chunker.js'
import { codedError } from '../local-faults.js'
import { openTracked, closeTracked, readFully } from './fd-accounting.js'
import { yieldToLoop } from '../yield-to-loop.js'

const VERIFY_YIELD_EVERY = 64
// The stash-fed drain never awaits, so the pump yields by bytes hashed, not by chunk count.
const DRAIN_YIELD_BYTES = 2 * 1024 * 1024

// Chunk index order is file offset order, so once chunk `hashFrontier` is present its bytes are
// fed and the frontier moves. A single-flight background pump: `state.draining` is set and cleared
// synchronously inside drainHash, because a stash-fed drain completes without awaiting and a
// promise-based gate would stay stale until its microtask clear (protomux delivers frame bursts
// synchronously). `advancePromise` is only the awaitable handle for finalize and pause; its clear
// is guarded against nulling a newer drain.
export function advanceHash(state) {
  if (!state.hasher || state.draining) return
  if (!(state.hashFrontier < state.chunks.length && state.received.has(state.hashFrontier))) return
  const p = drainHash(state)
  state.advancePromise = p
  p.catch(() => {}).then(() => { if (state.advancePromise === p) state.advancePromise = null })
}

// How much of the file the whole-file hash covers, 0..1.
export function hashedFraction(state) {
  if (state.hashFrontier >= state.chunks.length) return 1
  return state.size > 0 ? state.chunks[state.hashFrontier].offset / state.size : 1
}

// Run the pump to quiescence. `onProgress` hears the hashed fraction at each of the pump's yields,
// for a caller that has to wait the catch-up out.
export async function settleHash(state, onProgress = null) {
  if (!state.hasher) return
  state.onDrainYield = onProgress ? () => onProgress(hashedFraction(state)) : null
  try {
    advanceHash(state)
    while (state.advancePromise) { try { await state.advancePromise } catch {} }
  } finally {
    state.onDrainYield = null
  }
}

async function drainHash(state) {
  state.draining = true
  try {
    let sinceYield = 0
    while (state.fd != null && state.hashFrontier < state.chunks.length && state.received.has(state.hashFrontier)) {
      if (state.held.has(state.hashFrontier)) {
        await feedHeld(state)
        continue
      }
      // A stash hit is taken synchronously: only a read-back awaits.
      const buf = takeStashed(state, state.hashFrontier) ?? await readBack(state, state.hashFrontier)
      if (!buf) return
      state.hasher.update(buf)
      state.hashFrontier++
      sinceYield += buf.length
      if (sinceYield >= DRAIN_YIELD_BYTES) {
        sinceYield = 0
        await yieldToLoop()
        state.onDrainYield?.()
      }
    }
  } finally {
    state.draining = false
  }
}

// The frontier chunk is still in the receive thread's arena: the thread advances the content hash
// over it and hands the hash back. If the thread is gone, the same bytes are hashed here.
async function feedHeld(state) {
  const region = state.held.get(state.hashFrontier)
  state.held.delete(state.hashFrontier)
  try {
    const advanced = await state.thread.feed(region, state.hasher.snapshot())
    state.hasher = createStreamingHasher({ restore: advanced })
  } catch {
    state.hasher.update(region.view)
  }
  state.thread.release(region)
  state.stats.stashHits++
  state.hashFrontier++
}

function takeStashed(state, i) {
  const stashed = state.memChunks.get(i)
  if (stashed === undefined) return null
  state.memChunks.delete(i)
  state.memBytes -= stashed.length
  state.stats.stashHits++
  return stashed
}

// Null on an error or a short read: a zero-filled tail must never reach the hasher.
async function readBack(state, i) {
  const c = state.chunks[i]
  const buf = Buffer.alloc(c.length)
  let n = 0
  try { n = await readFully(state.fd, buf, c.length, c.offset) } catch { return null }
  if (n !== c.length) return null
  state.stats.readbacks++
  return buf
}

// Rebuild the received set from a same-size partial: async reads, a yield every
// VERIFY_YIELD_EVERY chunks, and the contiguous prefix fed into the hasher inline (one pass).
// Each report carries the fraction scanned and the intact bytes recovered so far, so the last one
// names the offset the fetch resumes from.
export async function recoverPartial(partialPath, meta, isCancelled, onVerifyProgress) {
  const received = new Set()
  const hasher = meta.contentHash ? createStreamingHasher({ size: meta.size }) : null
  let hashFrontier = 0
  const total = meta.chunks.length
  const maxLen = meta.chunks.reduce((m, c) => (c.length > m ? c.length : m), 0)
  const buf = Buffer.allocUnsafe(maxLen)
  let lastPct = -1
  let recovered = 0
  onVerifyProgress?.(0, 0)
  const fd = await openTracked(partialPath, 'r')
  try {
    for (let i = 0; i < total; i++) {
      if (isCancelled()) throw codedError('receive recovery cancelled', 'ECANCELLED')
      const ci = meta.chunks[i]
      let n = 0
      try { n = await readFully(fd, buf, ci.length, ci.offset) } catch {}
      const view = buf.subarray(0, ci.length)
      if (n === ci.length && hashChunk(view) === ci.hash) {
        received.add(i)
        recovered += ci.length
        if (hasher && i === hashFrontier) { hasher.update(view); hashFrontier++ }
      }
      if ((i & (VERIFY_YIELD_EVERY - 1)) === VERIFY_YIELD_EVERY - 1) {
        const pct = Math.floor(((i + 1) / total) * 100)
        if (pct !== lastPct) { lastPct = pct; onVerifyProgress?.(pct / 100, recovered) }
        await yieldToLoop()
      }
    }
  } finally {
    await closeTracked(fd)
  }
  onVerifyProgress?.(1, recovered)
  return { received, hasher, hashFrontier }
}
