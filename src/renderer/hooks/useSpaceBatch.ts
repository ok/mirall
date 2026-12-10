// The space screen's filter and its batch selection over loose files. A selection mixes own files
// and others', so the strip offers one verb per bucket; a Download groups the picked files by
// owner and sends one batch per owner. Folder cards take no part: they are hidden while the column
// is open. The filter term and the selection are screen-local and reset when the space changes
// without a remount.
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { request } from '../ipc/ipc.js'
import { useToast } from '../components/toast/ToastProvider.js'
import { useRunAction } from './useRunAction.js'
import { useBatchSelection } from './useBatchSelection.js'
import { useSelectionKeys } from './useSelectionKeys.js'
import { batchIsRecent, batchScope, settleDownloadBatch, startDownloadBatch, useDownloadBatch } from './useDownloadBatch.js'
import { useCancelAll, useRetireBatch } from './useFolderBatch.js'
import { downloadToToastId, type DownloadTo } from './useDownloadTo.js'
import { batchToastText } from '../model/batch-toast.js'
import { summarize, type Gesture } from '../model/batch-selection.js'
import { batchVerbsFor, isBatchSelectable } from '../model/file-row-action.js'
import { deriveDownloadProgress, type BatchProgress } from '../model/batch-progress.js'
import { filterSpace } from '../model/space-filter.js'
import { rowBytesOnDevice } from '../model/row-view.js'
import type { ShareWithRole } from './useShares.js'
import type { SelectAllBox } from '../components/listing/ListControlsRow.js'
import type { SelectionBarSummary } from '../components/batch/SelectionBar.js'
import type { PersonKey } from '../../shared/contract/principals.js'
import type { BatchDownloadResult } from '../../shared/contract/responses.js'
import type { FileEntry } from '../types/types.js'
import type { Decoration } from '../types/ui.js'

const NO_KEYS: readonly string[] = []

/** The selection key of a loose row: the owner separates two members' same-named files. */
export const looseSelectKey = (file: FileEntry): string => file.owner.publicKey + ':' + file.path

interface SpaceBatchArgs {
  spaceId: string
  files: readonly FileEntry[]
  shares: readonly ShareWithRole[]
  selfKey: PersonKey | null
  getDecoration: (path: string) => Decoration | null
  markSeeded: (paths: readonly string[]) => void
  downloadTo: DownloadTo
}

/** What a loose row needs to draw its box. */
export interface LooseSelection {
  mode: boolean
  selected: ReadonlySet<string>
  selectable: ReadonlySet<string>
  select: (key: string, gesture: Gesture) => boolean
  onBox: (key: string, shift: boolean) => void
}

export interface SpaceBatch {
  filter: string
  setFilter: (next: string) => void
  files: FileEntry[]
  shares: ShareWithRole[]
  matched: number | null
  total: number
  selection: LooseSelection
  selectAll: SelectAllBox | null
  selecting: boolean
  summary: SelectionBarSummary
  matchingCount: number
  unshareable: FileEntry[]
  /** No folder: the space's, as the strip's main half names it. */
  downloadSelected: (folder?: string) => void
  deselectHidden: () => void
  end: () => void
  progress: BatchProgress | null
  cancelAll: () => void
  /** The downloads last under way here were cancelled, not finished. */
  cancelled: boolean
}

export function useSpaceBatch({ spaceId, files, shares, selfKey, getDecoration, markSeeded, downloadTo }: SpaceBatchArgs): SpaceBatch {
  const { t } = useTranslation()
  const toast = useToast()
  const run = useRunAction()
  const scopeKey = batchScope(spaceId, null)

  const [filter, setFilter] = useState('')
  const [prevSpace, setPrevSpace] = useState(spaceId)
  if (prevSpace !== spaceId) { setPrevSpace(spaceId); setFilter('') }
  const view = useMemo(() => filterSpace({ files, shares }, filter), [files, shares, filter])

  const verbsOf = useCallback(
    (row: FileEntry) => batchVerbsFor(row, { isOwn: selfKey !== null && row.owner.publicKey === selfKey, manualControls: true, ownerFileVerbs: true }),
    [selfKey],
  )
  // Selectable rows in the rendered order; a row with no batch verb and no copy here has no box.
  const selectableAll = useMemo(() => new Set(files.filter((f) => isBatchSelectable(verbsOf(f))).map(looseSelectKey)), [files, verbsOf])
  const shown = useMemo(() => new Set(view.files.map(looseSelectKey)), [view.files])
  const matching = useMemo(() => new Set([...shown].filter((k) => selectableAll.has(k))), [shown, selectableAll])
  const order = useMemo(() => [...matching], [matching])
  const filesUnder = useCallback(() => NO_KEYS, [])

  const sel = useBatchSelection({ scopeKey, order, filesUnder, matching })
  const { select, end } = sel
  const onBox = useCallback((key: string, shift: boolean) => { select(key, shift ? 'range' : 'toggle') }, [select])
  const selection = useMemo<LooseSelection>(
    () => ({ mode: sel.mode, selected: sel.selected, selectable: selectableAll, select, onBox }),
    [sel.mode, sel.selected, selectableAll, select, onBox],
  )
  useSelectionKeys({ enabled: matching.size > 0, selecting: sel.mode, onSelectAll: sel.selectAll, onEnd: end })

  const full = useMemo(() => summarize({
    rows: files, keyOf: looseSelectKey, sizeOf: (f) => f.size, selected: sel.selected, shown, verbsOf,
  }), [files, sel.selected, shown, verbsOf])
  const summary: SelectionBarSummary = {
    count: full.count, bytes: full.bytes, hidden: full.hidden, onDevice: full.onDevice,
    download: full.download.length, unshare: full.unshare.length,
  }

  // One request per owner, one after the other: a loose transfer is named by its path alone, so
  // two owners' same-named files share one transfer identity, and a second request sent while the
  // first runs would attach to it instead of starting its own. The strip covers every picked file
  // from the press, since the requests take as long as the batch is large; once they are answered
  // it and the seeds keep only the owners whose batch started something.
  const { current, movedText } = downloadTo
  const downloadSelected = useCallback((folder?: string) => run(async () => {
    const byOwner = new Map<string, FileEntry[]>()
    for (const f of full.download) byOwner.set(f.owner.publicKey, [...(byOwner.get(f.owner.publicKey) ?? []), f])
    const destDir = folder ?? current?.path
    const started: FileEntry[] = []
    const results: BatchDownloadResult[] = []
    let failure: Error | null = null
    startDownloadBatch(scopeKey, full.download.map(looseSelectKey), 0, { handingOver: true })
    end()
    for (const [ownerKey, owned] of byOwner) {
      try {
        const res = await request('files:download-many', { spaceId, ownerKey, paths: owned.map((f) => f.path), destDir })
        if ('mirrored' in res) continue
        // A Cancel All stopped this owner's batch, and the owners after it are not asked.
        if (res.cancelled) break
        if (res.started > 0) started.push(...owned)
        results.push(res)
      } catch (err) {
        failure = err instanceof Error ? err : new Error(String(err))
      }
    }
    // Nothing to settle after a Cancel All: the batch is gone, and so is its toast.
    if (!settleDownloadBatch(scopeKey, started.map(looseSelectKey))) return
    if (started.length > 0) markSeeded(started.map((f) => f.path))
    const text = batchToastText({ results, moved: destDir ? movedText(destDir) : null, t })
    if (text) toast.info(text, { id: downloadToToastId(spaceId) })
    if (failure) throw failure
  }, 'transferFailed'), [run, full.download, current, movedText, spaceId, scopeKey, markSeeded, end, t, toast])

  const batch = useDownloadBatch(scopeKey)
  const recent = batch !== null && batchIsRecent(batch)
  const progress = useMemo(() => deriveDownloadProgress({
    rows: files,
    keyOf: looseSelectKey,
    bytesOf: (row) => rowBytesOnDevice(row, getDecoration(row.path)),
    batchKeys: batch?.keys,
    recent,
  }), [files, getDecoration, batch, recent])
  useRetireBatch(scopeKey, batch, progress)
  const { cancelAll, cancelled } = useCancelAll(scopeKey, { spaceId, shareId: null }, progress !== null)

  return {
    filter,
    setFilter,
    files: view.files,
    shares: view.shares,
    matched: view.matched,
    total: view.total,
    selection,
    selectAll: matching.size > 0 ? {
      open: sel.mode,
      state: sel.topState,
      label: t(filter.trim() ? 'batch.selectAllMatching' : 'batch.selectAll', { count: matching.size }),
      onToggle: sel.toggleTop,
    } : null,
    selecting: sel.mode,
    summary,
    matchingCount: matching.size,
    unshareable: full.unshare,
    downloadSelected,
    deselectHidden: sel.deselectHidden,
    end,
    progress,
    cancelAll,
    cancelled,
  }
}
