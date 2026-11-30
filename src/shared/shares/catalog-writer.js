import { fileKey, catalogEntry, classifyEntryNode, mtimeRefreshedValue } from './catalog-keys.js'
import { ownCatalog } from './own-catalog.js'
import { getRuntimeConfig } from '../core/runtime-config.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('catalog-writer')

// Buffers catalog writes during a folder scan and commits them in one Hyperbee
// batch per flush, so the catalog core advances in fewer, atomic heads (a peer
// never reads a half-written group). Flushes on whichever comes first: flushMs
// elapsed or maxOps buffered. Ops on the same key coalesce (advertise+setHash →
// one write). Method signatures mirror ownCatalogWriter so it drops into publishContent
// via the `catalog` option; the per-op value shape and merge guards mirror
// own-catalog's advertise/setMaterializedHash/refreshMtime/tombstone. Each write resolves to
// `{ landed }` — a promise for the flush that carries it, true when that flush wrote it and false
// when it dropped it — so a caller that must act only once the write is durable (drop a serve
// reference after its tombstone) can wait for exactly that, without awaiting the flush inline.
// The ops that change one field of the entry already there, read at flush time.
const isMerge = (op) => op.kind === 'setHash' || op.kind === 'setMtime'

// What the op a generation holds for a key becomes when `op` is staged over it. A merge folds into
// a put of the same generation; anything else replaces what was staged. Null for two different
// merges, which one op cannot carry: the earlier one lands in its own flush.
function coalesce(prev, op) {
  if (prev?.kind === 'put' && op.kind === 'setHash') return { kind: 'put', value: { ...prev.value, contentHash: op.contentHash } }
  if (prev?.kind === 'put' && op.kind === 'setMtime') return { kind: 'put', value: { ...prev.value, mtime: op.mtime } }
  if (prev && isMerge(prev) && isMerge(op) && prev.kind !== op.kind) return null
  return op
}

// The value an op that is not a put writes over the node it finds, or null to leave the entry as
// it is.
function mergedValue(node, op) {
  if (op.kind === 'setMtime') return mtimeRefreshedValue(node, op.mtime)
  if (op.kind === 'setHash') {
    return !node.value.deletedAt && node.value.contentHash !== op.contentHash ? { ...node.value, contentHash: op.contentHash } : null
  }
  return { ...node.value, deletedAt: Date.now() }
}

export function createCatalogBatch(spaceId, {
  flushMs = getRuntimeConfig().catalogFlushMs,
  maxOps = getRuntimeConfig().catalogFlushMaxOps,
  schedule = setTimeout,
  clear = clearTimeout,
  resolveBee = () => ownCatalog(spaceId),
} = {}) {
  // A generation is one flush's worth of ops: the one still being staged into, then every one
  // handed to a flush that has not landed yet (oldest first). Read-your-writes (get) folds all of
  // them over the bee, so a publish never re-hashes a file whose materialized hash is mid-flush
  // — whether that flush is running or queued behind another.
  const newGen = () => { const g = { ops: new Map(), landed: null, land: null }; g.landed = new Promise((r) => { g.land = r }); return g }
  let cur = newGen()
  const inflight = []
  let timer = null
  let flushing = Promise.resolve()
  let closed = false

  const arm = () => {
    if (timer !== null || cur.ops.size === 0) return
    timer = schedule(() => { timer = null; void flush() }, flushMs)
    timer?.unref?.()
  }

  const stage = (key, op) => {
    if (closed) throw new Error('catalog batch is closed')
    const staged = coalesce(cur.ops.get(key), op)
    if (!staged) void flush()
    const gen = cur
    gen.ops.set(key, staged ?? op)
    if (gen.ops.size >= maxOps) void flush()
    else arm()
    return gen.landed
  }

  function flush() {
    if (timer !== null) { clear(timer); timer = null }
    if (cur.ops.size === 0) return flushing
    const gen = cur
    cur = newGen()
    inflight.push(gen)
    // Chained via .then (single-flight) and NEVER re-thrown: a flush is best-effort and the scan
    // driving it must survive a failed write. A rejection here would poison `flushing` for every
    // later flush/close. Log and continue; dropped ops self-heal on the next full scan.
    flushing = flushing.then(async () => {
      let written = false
      const bee = await resolveBee()
      const batch = bee.batch()
      try {
        for (const [key, op] of gen.ops) {
          if (op.kind === 'put') { await batch.put(key, op.value); continue }
          const node = await batch.get(key)
          if (!node?.value) continue
          const value = mergedValue(node, op)
          if (value) await batch.put(key, value)
        }
        await batch.flush()
        written = true
      } catch (err) {
        try { await batch.close?.() } catch {}
        log.warn('catalog batch flush dropped ' + gen.ops.size + ' op(s):', err.message)
      } finally {
        inflight.splice(inflight.indexOf(gen), 1)
        gen.land(written)
      }
    })
    return flushing
  }

  return {
    async advertise(_spaceId, shareId, relPath, { size, mtime, contentHash = null }) {
      return { landed: stage(fileKey(shareId, relPath), { kind: 'put', value: { size, mtime, contentHash } }) }
    },
    async setMaterializedHash(_spaceId, shareId, relPath, contentHash) {
      return { landed: stage(fileKey(shareId, relPath), { kind: 'setHash', contentHash }) }
    },
    async refreshMtime(_spaceId, shareId, relPath, mtime) {
      return { landed: stage(fileKey(shareId, relPath), { kind: 'setMtime', mtime }) }
    },
    async tombstone(_spaceId, shareId, relPath) {
      return { landed: stage(fileKey(shareId, relPath), { kind: 'tombstone' }) }
    },
    // What a reader of THIS batch sees for a path: every un-landed op for it, oldest first,
    // applied over the bee. The bee is consulted only when the oldest op needs a base (a merge).
    async get(_spaceId, shareId, relPath) {
      const key = fileKey(shareId, relPath)
      const ops = []
      for (const gen of inflight) { const op = gen.ops.get(key); if (op) ops.push(op) }
      const staged = cur.ops.get(key)
      if (staged) ops.push(staged)
      let entry = null
      if (!ops.length || isMerge(ops[0])) {
        const bee = await resolveBee()
        const state = classifyEntryNode(await bee.get(key))
        entry = state && !state.removed ? catalogEntry(relPath, state) : null
      }
      for (const op of ops) {
        if (op.kind === 'put') entry = catalogEntry(relPath, op.value)
        else if (op.kind === 'tombstone') entry = null
        else if (op.kind === 'setMtime') entry = entry?.contentHash ? { ...entry, mtime: op.mtime } : entry
        else if (entry) entry = { ...entry, contentHash: op.contentHash }
      }
      return entry
    },
    flush,
    async close() { closed = true; await flush() },
  }
}
