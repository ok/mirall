// The receive's hash thread and the shared memory a received chunk waits in while it is checked.
//
// A chunk is copied once into a region of the arena; the thread hashes it there and, once the chunk
// is verified and written, feeds it into the file's content hash. The thread keeps no state between
// messages: the content hash travels as a snapshot and comes back advanced, so the worker thread
// always holds a hash it can continue from by itself.
//
// The arena is fixed, which bounds the memory whatever arrives: a chunk that finds no room is
// verified on the worker thread instead and never waits. The thread starts with the first chunk
// that uses it and lives until close(); idle, its channel is unreferenced.

import Thread from 'bare-thread'
import { openThread, closeLink, HashThreadsStopped, HASH_THREAD_ENTRY, MAX_STARTS } from './hash-threads.js'

// Today's stash budget: what a receive may keep in memory for its content hash.
export const ARENA_BYTES_DEFAULT = 16 * 1024 * 1024
// The smallest region. The largest chunk of the smallest tier fits one.
const UNIT_BYTES = 64 * 1024

/** The thread went away with this request unanswered; the caller hashes it on the worker thread. */
export class ReceiveThreadStopped extends HashThreadsStopped {}

// opts.onUnavailable({ reason, retry }) hears each time the thread could not be started or stopped.
export function createReceiveThread({ arenaBytes = ARENA_BYTES_DEFAULT, onUnavailable = null, entry = HASH_THREAD_ENTRY } = {}) {
  const units = Math.max(1, Math.floor(arenaBytes / UNIT_BYTES))
  const arena = new SharedArrayBuffer(units * UNIT_BYTES)
  const bytes = Buffer.from(arena)
  const used = new Uint8Array(units)
  const pending = new Map() // request id → { resolve, reject }
  let link = null
  let starts = 0
  let closed = false
  let nextId = 1
  let heldBytes = 0

  const report = (err) => {
    try { onUnavailable?.({ reason: err.message, retry: starts < MAX_STARTS }) } catch {}
  }

  // Takes the link out of use and hands every waiting request back to its caller.
  function retire(stoppedLink, err) {
    if (link !== stoppedLink) return false
    link = null
    if (pending.size > 0) stoppedLink.port.unref()
    const waiting = [...pending.values()]
    pending.clear()
    for (const request of waiting) request.reject(new ReceiveThreadStopped(err.message))
    return true
  }

  // The thread went by itself.
  function onStopped(stoppedLink, err) {
    if (!retire(stoppedLink, err)) return
    report(err)
    closeLink(stoppedLink)
  }

  function ensureStarted() {
    if (link) return link
    if (closed || starts >= MAX_STARTS) return null
    starts++
    try {
      const started = openThread('receive', Thread.prepare(entry, { shared: true }), Thread.mountFor(entry), { arena })
      started.onMessage = (msg) => {
        const request = pending.get(msg.id)
        if (!request) return
        pending.delete(msg.id)
        if (pending.size === 0) started.port.unref()
        started.asked = false
        sendNext(started)
        request.resolve(msg)
      }
      started.queue = []
      started.feeds = []
      started.asked = false
      started.port.unref()
      started.stopped.then((err) => onStopped(started, err))
      link = started
    } catch (err) {
      report(err)
      return null
    }
    return link
  }

  // One request in the channel at a time, the next after its answer: a channel closes only once
  // everything written to it was read, so nothing may wait in it behind a thread that has stopped
  // reading. The thread hashes one request at a time anyway.
  function sendNext(to) {
    if (to.asked || link !== to) return
    // A content-hash step goes first: it frees the region a verified chunk still occupies, and the
    // chunks waiting to be checked need that room.
    const next = to.feeds.shift() ?? to.queue.shift()
    if (!next) return
    to.asked = true
    Promise.resolve(to.port.write(next)).catch((err) => onStopped(to, err))
  }

  function ask(msg) {
    const to = ensureStarted()
    if (!to) return Promise.reject(new ReceiveThreadStopped('receive hash thread unavailable'))
    const id = nextId++
    return new Promise((resolve, reject) => {
      // Referenced exactly while an answer is owed: the channel counts its references.
      if (pending.size === 0) to.port.ref()
      pending.set(id, { resolve, reject })
      ;(msg.state === undefined ? to.queue : to.feeds).push({ ...msg, id })
      sendNext(to)
    })
  }

  // First fit over the unit map: regions are few and short-lived.
  function findRun(count) {
    let run = 0
    for (let i = 0; i < units; i++) {
      run = used[i] ? 0 : run + 1
      if (run === count) return i - count + 1
    }
    return -1
  }

  return {
    /** Arena bytes taken, in whole units: what a region occupies, not what its chunk measures. */
    get heldBytes() { return heldBytes },
    // Copies a chunk into the arena. Null when the thread cannot be used or there is no room: the
    // caller then verifies the chunk where it is.
    hold(data) {
      if (data.length === 0 || !ensureStarted()) return null
      const count = Math.ceil(data.length / UNIT_BYTES)
      const first = count <= units ? findRun(count) : -1
      if (first === -1) return null
      used.fill(1, first, first + count)
      const at = first * UNIT_BYTES
      const view = bytes.subarray(at, at + data.length)
      view.set(data)
      heldBytes += count * UNIT_BYTES
      // kept: the receive holds the region on for its content hash, and releases it after that.
      return { at, len: data.length, first, count, view, kept: false }
    },
    release(region) {
      if (region.count === 0) return
      used.fill(0, region.first, region.first + region.count)
      heldBytes -= region.count * UNIT_BYTES
      region.count = 0
    },
    /** @returns {Promise<string>} the chunk hash of the region's bytes */
    async hash(region) {
      return (await ask({ at: region.at, len: region.len })).hash
    },
    // Feeds the region into a content hash given as a snapshot; resolves the snapshot after it.
    async feed(region, snapshot) {
      const answer = await ask({ at: region.at, len: region.len, state: snapshot.state, bytes: snapshot.bytes })
      return { state: Buffer.from(answer.state), bytes: answer.bytes }
    },
    // Ends the thread at once. Requests in flight reject, and their callers hash on this thread.
    async close() {
      closed = true
      const ending = link
      if (!ending) return
      retire(ending, new Error('receive hash thread closed'))
      await closeLink(ending)
      ending.thread.join()
    },
  }
}
