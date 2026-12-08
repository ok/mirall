// What a folder share's rows do and show beyond the listing itself, which useFolderListing reads a
// page at a time: the live transfer frames the rows derive their lane from, the bar seeded by a
// download just asked for, and the two row actions.
import { useState, useCallback } from 'react'
import { request } from '../ipc/ipc.js'
import { revealOnClient } from '../platform/reveal-client.js'
import { shareDecoKey } from '../../shared/contract/decoration-key.js'
import { useDecorations } from './useDecorations.js'
import { useRunAction } from './useRunAction.js'

export function useShareFiles(spaceId: string, ownerKey: string, shareId: string) {
  const { byKey: decorations } = useDecorations('transfer', spaceId, shareDecoKey(shareId, ''))
  const run = useRunAction()

  // Paths whose download was just requested. An override rather than a write into the list: seeded
  // into the rows it would be dropped by the next refetch, and the seed exists only to cover the
  // gap before the first decoration frame arrives.
  const [seeded, setSeeded] = useState<ReadonlySet<string>>(new Set())

  // An accessor, not a merged field: merging would build a new row object every frame. Which phase
  // a frame may paint is rowView.js's judgement.
  const getDecoration = useCallback(
    (relPath: string) => decorations.get(shareDecoKey(shareId, relPath)) ?? null,
    [decorations, shareId],
  )
  const isSeeded = useCallback((relPath: string) => seeded.has(relPath), [seeded])
  // Seeds the progress bar; the row's status flips to 'downloading' from the worker's re-derive
  // (the engine emits share-files-updated on start), not a client override.
  const markSeeded = useCallback((relPaths: readonly string[]) => {
    setSeeded((prev) => { const next = new Set(prev); for (const relPath of relPaths) next.add(relPath); return next })
  }, [])

  // Pause and cancel are useTransferControls', shared with the space screen.
  const downloadFile = useCallback(
    (relPath: string, destDir?: string) => run(async () => {
      const res = await request('share:read-file', { spaceId, ownerKey, shareId, relPath, destDir })
      // The union is the point: a read that was already ours, synced by a mirror, or queued behind
      // the download engine starts no transfer and seeds no bar.
      if (!('transferId' in res)) return
      markSeeded([relPath])
    }),
    [run, spaceId, ownerKey, shareId, markSeeded]
  )

  const revealFile = useCallback(
    (relPath: string) => run(async () => revealOnClient(await request('share:reveal-file', { spaceId, ownerKey, shareId, relPath }))),
    [run, spaceId, ownerKey, shareId]
  )

  return { decorations, getDecoration, isSeeded, markSeeded, downloadFile, revealFile }
}
