// Keeps serveIndex and the overlay's path map in lockstep: a file is servable by its content hash
// only while both hold it. The index refcounts by (space, share, path), so content-addressed dedup
// (two paths, one hash) survives a per-path delete. A servable is
// { spaceId, shareId, relPath, absPath, contentHash, size }.
import { getOverlay } from './overlay-instance.js'
import { serveIndex } from './overlay-serve-index.js'
import { createLogger } from '../../core/logger.js'

const log = createLogger('overlay')

// Registers lazily: the path+hash now, the chunk map on the first peer fetch. registerFile returns
// null when the source vanished at register time, and a serve nothing can back is never claimed.
export async function makeServable({ spaceId, shareId, relPath, absPath, contentHash, size }) {
  const overlay = getOverlay()
  if (!overlay) return
  const registered = await overlay.registerFile(absPath, { contentHash, size })
  if (!registered) return
  serveIndex.add(contentHash, spaceId, shareId, relPath, absPath)
}

// The reconcile's self-heal for a file it will not re-publish: free while the reference is held.
export async function ensureServable(servable) {
  const { contentHash, spaceId, shareId, relPath } = servable
  if (serveIndex.hasRef(contentHash, spaceId, shareId, relPath)) return
  await makeServable(servable)
}

// Drops this path's reference; the durable chunk map goes only with the last one. The overlay holds
// one source per hash, the last one registered, so while other paths still advertise the hash it is
// pointed at one of them: it may have been served from the file that just went.
export async function evictIfUnreferenced({ contentHash, spaceId, shareId, relPath }) {
  if (!contentHash) return
  if (!serveIndex.remove(contentHash, spaceId, shareId, relPath)) return await serveFromRemaining(contentHash)
  try { await getOverlay()?.evictContent(contentHash) } catch (err) { log.warn('evictContent failed:', err.message) }
}

// The path has new content; what it held before may still be advertised by another path. The old
// chunk map stays: compaction rebuilds the index only when it finds a map to drop, so deleting it
// here would leave its bytes on disk with nothing to reclaim them.
export async function releaseReplaced({ contentHash, spaceId, shareId, relPath }) {
  if (!contentHash) return
  if (!serveIndex.remove(contentHash, spaceId, shareId, relPath)) await serveFromRemaining(contentHash)
}

async function serveFromRemaining(contentHash) {
  for (const absPath of serveIndex.sourcesFor(contentHash)) {
    if (await getOverlay()?.registerFile(absPath, { contentHash })) return
  }
}
