// A folder share's live scan status: how many of its files are still queued or being hashed.
//
// Two sources, one shape. Our OWN share reports locally through
// `event:owned-folder-index-progress`, with `owned-folder:index-status` as the on-mount backstop so
// the notice is right before any event arrives. A PEER's share arrives as
// `event:share-index-progress`, re-announced by its owner over the handshake channel — ephemeral by
// design (a queue is not durable state), so there is nothing to read on mount and it stays blank
// until the first frame.
//
// Named subscriptions, not reconcile scopes: both are `decoration` events
// (test/unit/event-taxonomy.test.js), so they carry no scope and must never get a POKE_SCOPE row.
import { useState, useEffect } from 'react'
import { request, subscribe } from '../ipc/ipc.js'
import type { IndexStatus } from '../model/index-summary.js'

interface IndexProgressEvent extends IndexStatus {
  spaceId: string
  shareId: string
  ownerKey?: string
}

// The fields the folder screen reads, so both sources hold the same shape and a later reader cannot
// come to depend on a field only one of them carries. A peer's frame has no waiting or
// missing count: how many files an owner holds back or lacks is the owner's to see.
function narrow(s: IndexStatus | null | undefined): IndexStatus {
  return { adding: s?.adding, bytesQueued: s?.bytesQueued, waiting: s?.waiting, fileLimit: s?.fileLimit, missing: s?.missing }
}

interface IndexProgressSource {
  /** Our own share: report locally and read the backstop. */
  own: boolean
  /** The share's owner. A peer frame is accepted only from them. */
  ownerKey: string
  /**
   * Whether the source can still speak for itself — always true for our own share, and for a peer's
   * only while they are reachable. NOT merely a paint gate: a peer that drops mid-scan sends no
   * closing frame, so a latched count would survive the outage and reappear the moment presence
   * returned, describing work that finished long ago. A TTL would be the wrong instrument here —
   * frames are emitted when the queue changes shape, and a single multi-GB hash is minutes of
   * legitimate silence.
   */
  live: boolean
}

export function useIndexProgress(spaceId: string, shareId: string, source: IndexProgressSource): IndexStatus | null {
  const { own, ownerKey, live } = source
  const [status, setStatus] = useState<IndexStatus | null>(null)
  // Cleared DURING RENDER, not in the effect: an effect-time reset runs after the render that
  // already carries the new inputs — one frame of the previous count under this header. The screen
  // is keyed per share, so a SHARE change remounts and cannot reach here; `live` and `ownerKey`
  // cannot. They flip in place while the folder stays open, which is what this still covers: a
  // departed peer's scan count must drop, not latch.
  const key = [spaceId, shareId, own, ownerKey, live].join('|')
  const [watched, setWatched] = useState(key)
  if (watched !== key) {
    setWatched(key)
    setStatus(null)
  }

  useEffect(() => {
    if (!spaceId || !shareId || !live) return
    let alive = true
    // Frames arrive every ~500ms during a scan, so the backstop's answer can resolve AFTER one and
    // be older than it — the count would visibly step backwards. It is a cold start, not a source
    // of truth: once anything live has landed, it yields.
    let sawFrame = false
    if (own) {
      request('owned-folder:index-status', { spaceId, shareId })
        .then((s) => { if (alive && !sawFrame) setStatus(narrow(s as IndexStatus)) })
        .catch(() => {})
    }
    const event = own ? 'event:owned-folder-index-progress' : 'event:share-index-progress'
    const unsub = subscribe<IndexProgressEvent>(event, (msg) => {
      if (msg.spaceId !== spaceId || msg.shareId !== shareId) return
      // A peer frame describes someone else's share unless it came from that share's owner.
      if (!own && msg.ownerKey !== ownerKey) return
      sawFrame = true
      setStatus(narrow(msg))
    })
    return () => { alive = false; unsub() }
  }, [spaceId, shareId, own, ownerKey, live])

  return status
}
