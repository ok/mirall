// The batches the user started this session, keyed by listing, so the progress strip and its
// Cancel All can address the set. A second Download on the same listing merges into the one
// strip. View state: not persisted, and dropped with the space it belongs to.
import { useSyncExternalStore } from 'react'
import { subscribe as subscribeEvent } from '../ipc/ipc.js'
import type { DownloadBatchStarted } from '../../shared/contract/responses.js'

export interface DownloadBatch {
  keys: readonly string[]
  /** The size of the files asked for, where the caller knows it: a windowed list cannot sum its rows. */
  bytes: number
  startedAt: number
  /** How many requests the batch was put together from. */
  requests: number
  /** The requests still starting their files, oldest first, each with what it asked for. */
  handingOver: readonly { keys: readonly string[], bytes: number }[]
}

/** How long after a start every selected row still counts as live, before the listing has re-derived it. */
export const BATCH_START_GRACE_MS = 5000

const store = new Map<string, DownloadBatch>()
const listeners = new Set<() => void>()

function emit() {
  for (const fn of listeners) fn()
}

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function batchScope(spaceId: string, shareId: string | null): string {
  return shareId ? `share:${spaceId}:${shareId}` : `space:${spaceId}`
}

function spaceOf(scopeKey: string): string {
  return scopeKey.split(':')[1] ?? ''
}

// The grace window ends with a render of its own, so a strip whose rows never started goes
// without waiting for an unrelated re-render.
let graceTimer: ReturnType<typeof setTimeout> | null = null

function openStartWindow(): void {
  if (graceTimer) clearTimeout(graceTimer)
  graceTimer = setTimeout(() => { graceTimer = null; emit() }, BATCH_START_GRACE_MS + 50)
}

/**
 * Records a batch. `handingOver` says its request is still starting the files, which for a large
 * batch takes as long as the batch is large: the batch then counts from the press, and
 * settleDownloadBatch ends that when the request is answered.
 */
export function startDownloadBatch(scopeKey: string, keys: readonly string[], bytes = 0, { handingOver = false } = {}): void {
  const prev = store.get(scopeKey)
  const merged = prev ? [...new Set([...prev.keys, ...keys])] : [...keys]
  const waiting = prev?.handingOver ?? []
  store.set(scopeKey, {
    keys: merged,
    bytes: (prev?.bytes ?? 0) + bytes,
    startedAt: Date.now(),
    requests: (prev?.requests ?? 0) + 1,
    handingOver: handingOver ? [...waiting, { keys: [...keys], bytes }] : waiting,
  })
  openStartWindow()
  emit()
}

/**
 * The oldest request still handing over was answered. `kept` names the files it left under way,
 * null for all of them: the rest leave the batch, with their bytes when none stayed. The start
 * window opens here, for the listing to re-derive the rows the request started. Returns false
 * when no request was handing over, as after a Cancel All.
 */
export function settleDownloadBatch(scopeKey: string, kept: readonly string[] | null = null): boolean {
  const prev = store.get(scopeKey)
  const settled = prev?.handingOver[0]
  if (!prev || !settled) return false
  const keep = kept === null ? null : new Set(kept)
  const dropped = keep === null ? new Set<string>() : new Set(settled.keys.filter((key) => !keep.has(key)))
  const keys = prev.keys.filter((key) => !dropped.has(key))
  const handingOver = prev.handingOver.slice(1)
  if (keys.length === 0 && handingOver.length === 0) {
    store.delete(scopeKey)
  } else {
    const bytes = dropped.size === settled.keys.length ? Math.max(0, prev.bytes - settled.bytes) : prev.bytes
    store.set(scopeKey, { keys, bytes, startedAt: Date.now(), requests: prev.requests, handingOver })
    openStartWindow()
  }
  emit()
  return true
}

// A folder's batch is named by a rule, so only the worker knows which files it holds. It says so
// before it starts the first one, and the batch is recorded here, once for the app (main.tsx).
export function installDownloadBatchBridge(): () => void {
  return subscribeEvent<DownloadBatchStarted>('event:download-batch-progress', (msg) => {
    startDownloadBatch(batchScope(msg.spaceId, msg.shareId), msg.relPaths, msg.bytes, { handingOver: true })
  })
}

export function hasDownloadBatch(scopeKey: string): boolean {
  return store.has(scopeKey)
}

/** Whether a batch's files may not have reached the rows yet: still handing over, or inside its start window. */
export function batchIsRecent(batch: DownloadBatch): boolean {
  return batch.handingOver.length > 0 || Date.now() - batch.startedAt < BATCH_START_GRACE_MS
}

export function clearDownloadBatch(scopeKey: string): void {
  if (!store.delete(scopeKey)) return
  emit()
}

export function pruneDownloadBatches(liveSpaceIds: Iterable<string>): void {
  const live = new Set(liveSpaceIds)
  let changed = false
  for (const key of [...store.keys()]) {
    if (live.has(spaceOf(key))) continue
    store.delete(key)
    changed = true
  }
  if (changed) emit()
}

export function useDownloadBatch(scopeKey: string): DownloadBatch | null {
  return useSyncExternalStore(subscribe, () => store.get(scopeKey) ?? null)
}
