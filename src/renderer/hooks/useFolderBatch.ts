// Batch selection on a browse folder: which rows can be ticked, what the selection can do, the
// request a Download sends, and the strip of the batch it started. Only a browse folder offers it:
// an own or a mirrored folder's rows carry no verb a batch could act on. The list holds only the
// rows in view, so the selection is a rule and the worker says what it covers; the pure rules live
// in model/folder-selection.js and model/batch-progress.js; this is the wiring.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { invalidateKey } from '../store/query-store.js'
import { useTranslation } from 'react-i18next'
import { request } from '../ipc/ipc.js'
import { useQuery } from '../store/useQuery.js'
import { useToast } from '../components/toast/ToastProvider.js'
import { useRunAction } from './useRunAction.js'
import { useSelectionKeys } from './useSelectionKeys.js'
import { useTransferControls } from './useTransferControls.js'
import { batchIsRecent, batchScope, clearDownloadBatch, startDownloadBatch, useDownloadBatch, type DownloadBatch } from './useDownloadBatch.js'
import { TOP_BOX, dirId, type Gesture } from '../model/batch-selection.js'
import { RULE_AT_REST, keepShown, nextRuleSelection, selectAllShown, type RuleContext, type RuleSelection, type RowRef } from '../model/folder-selection.js'
import { indexOfRow, parentOf } from '../model/folder-rows.js'
import { batchVerbsFor, isBatchSelectable } from '../model/file-row-action.js'
import { deriveShareProgress, type BatchProgress } from '../model/batch-progress.js'
import { rowBytesOnDevice } from '../model/row-view.js'
import { batchToastText } from '../model/batch-toast.js'
import { folderBoxState, needleOf, ruleCovers, ruleIsEmpty, type SelectionRule } from '../../shared/contract/selection-rule.js'
import { compareListingOrder } from '../../shared/contract/listing-order.js'
import { downloadToToastId, type DownloadTo } from './useDownloadTo.js'
import type { FolderListing } from './useFolderListing.js'
import type { TreeSelection } from '../components/folder/FolderTree.js'
import type { SelectAllBox } from '../components/listing/ListControlsRow.js'
import type { SelectionBarSummary } from '../components/batch/SelectionBar.js'
import type { ShareFileRow } from '../types/types.js'
import type { Decoration } from '../types/ui.js'

const BROWSE_CTX = { isOwn: false, manualControls: true, ownerFileVerbs: false }
const NO_ROWS: ShareFileRow[] = []
const NOTHING: SelectionBarSummary = { count: 0, bytes: 0, hidden: 0, onDevice: 0, download: 0, unshare: 0 }
const DIR_PREFIX = dirId('')
const SUMMARY = 'share:selection-summary'

interface FolderBatchArgs {
  spaceId: string
  share: { id: string, owner: string }
  /** True on a browse folder, the only role that offers selection. */
  offered: boolean
  listing: Pick<FolderListing, 'segments' | 'shownFilter' | 'top' | 'placeOf' | 'entryOf'>
  getDecoration: (relPath: string) => Decoration | null
  markSeeded: (relPaths: readonly string[]) => void
  downloadTo: DownloadTo
}

export interface FolderBatch {
  selection: TreeSelection | null
  selectAll: SelectAllBox | null
  selecting: boolean
  summary: SelectionBarSummary
  matchingCount: number
  /** No folder: the space's, as the strip's main half names it. */
  downloadSelected: (folder?: string) => void
  deselectHidden: () => void
  end: () => void
  progress: BatchProgress | null
  cancelAll: () => void
}

/** A batch none of whose files is under way any more is retired once its start window has passed. */
export function useRetireBatch(scopeKey: string, batch: DownloadBatch | null, progress: BatchProgress | null): void {
  useEffect(() => {
    if (batch && !progress?.batchLive && !batchIsRecent(batch)) clearDownloadBatch(scopeKey)
  }, [scopeKey, batch, progress])
}

/** Cancel All stops every download the strip counts, and forgets the batch. */
export function useCancelAll(scopeKey: string, progress: BatchProgress | null): () => void {
  const { cancelMany } = useTransferControls()
  return useCallback(() => {
    if (progress) cancelMany(progress.transferIds)
    clearDownloadBatch(scopeKey)
  }, [progress, cancelMany, scopeKey])
}

const selectableRow = (file: ShareFileRow) => isBatchSelectable(batchVerbsFor(file, BROWSE_CTX))

/**
 * What the rule covers, asked of the worker: the window holds a slice of the folder and cannot
 * count a ticked folder's files. Read again when the share's files change, which is a download
 * starting or landing; the last answer stays up while the next is on its way.
 */
function useSelectionSummary(target: { spaceId: string, ownerKey: string, shareId: string }, rule: SelectionRule, filter: string, active: boolean): SelectionBarSummary {
  const { spaceId, shareId } = target
  const empty = !active || ruleIsEmpty(rule)
  const { data } = useQuery(
    SUMMARY,
    { ...target, rule: JSON.stringify(rule), filter },
    useMemo(() => [{ kind: 'share-files' as const, spaceId, shareId }], [spaceId, shareId]),
    { coalesceMs: 750, enabled: !empty },
  )
  const last = useRef<SelectionBarSummary>(NOTHING)
  if (data) last.current = { count: data.count, bytes: data.bytes, hidden: data.hidden, onDevice: data.onDevice, download: data.download, unshare: 0 }
  // One entry per rule asked about: they go with the selection.
  useEffect(() => {
    if (empty) invalidateKey((key) => key.startsWith(SUMMARY + '?'))
  }, [empty])
  useEffect(() => () => { invalidateKey((key) => key.startsWith(SUMMARY + '?')) }, [])
  if (empty) last.current = NOTHING
  return last.current
}

export function useFolderBatch({ spaceId, share, offered, listing, getDecoration, markSeeded, downloadTo }: FolderBatchArgs): FolderBatch {
  const { id: shareId, owner: ownerKey } = share
  const { segments, shownFilter, placeOf, entryOf } = listing
  const needle = needleOf(shownFilter)
  const shownTotal = listing.top?.total ?? 0
  const { t } = useTranslation()
  const toast = useToast()
  const run = useRunAction()
  const scopeKey = batchScope(spaceId, shareId)

  // Screen-local by design: a selection never survives navigating away, and a share that changes
  // without a remount resets it during render.
  const [state, setState] = useState<RuleSelection>(RULE_AT_REST)
  const [prevScope, setPrevScope] = useState(scopeKey)
  // Gestures read the live state through a ref: two clicks inside one frame must see each other.
  const live = useRef(state)
  if (prevScope !== scopeKey) {
    setPrevScope(scopeKey)
    live.current = RULE_AT_REST
    setState(RULE_AT_REST)
  }
  const commit = useCallback((next: RuleSelection) => {
    live.current = next
    setState(next)
  }, [])

  const locate = useCallback((id: string): RowRef | null => {
    if (id.startsWith(DIR_PREFIX)) {
      const index = indexOfRow(segments, { folder: id.slice(DIR_PREFIX.length) })
      return index < 0 ? null : { id, index, name: null }
    }
    const index = indexOfRow(segments, { dir: parentOf(id), at: placeOf(id) })
    return index < 0 ? null : { id, index, name: id.slice(id.lastIndexOf('/') + 1) }
  }, [segments, placeOf])
  const context: RuleContext = {
    needle, compare: compareListingOrder, segments, locate,
    selectable: (id) => { const row = entryOf(id); return row !== null && selectableRow(row) },
  }
  const ctx = useRef(context)
  ctx.current = context

  const select = useCallback((id: string, gesture: Gesture) => {
    const next = nextRuleSelection(live.current, id, gesture, ctx.current)
    if (!next) return false
    commit(next)
    return true
  }, [commit])
  const onBox = useCallback((id: string, shift: boolean) => { select(id, shift ? 'range' : 'toggle') }, [select])
  const end = useCallback(() => { commit(RULE_AT_REST) }, [commit])
  const selectAllNow = useCallback(() => { commit(selectAllShown(live.current, ctx.current.needle)) }, [commit])
  const deselectHidden = useCallback(() => { commit(keepShown(live.current, ctx.current.needle)) }, [commit])

  const selection = useMemo<TreeSelection | null>(() => (offered ? {
    mode: state.mode,
    fileOn: (relPath) => ruleCovers(state.rule, relPath, compareListingOrder),
    folderState: (path) => folderBoxState(state.rule, path, needle),
    selectable: selectableRow,
    select,
    onBox,
  } : null), [offered, state, needle, select, onBox])
  useSelectionKeys({ enabled: offered && shownTotal > 0, selecting: state.mode, onSelectAll: selectAllNow, onEnd: end })

  const { data: underWay } = useQuery(
    'share:list-under-way',
    { spaceId, ownerKey, shareId },
    useMemo(() => [{ kind: 'share-files' as const, spaceId, shareId }], [spaceId, shareId]),
    { coalesceMs: 750, enabled: offered },
  )
  const rows = underWay?.entries ?? NO_ROWS
  const summary = useSelectionSummary({ spaceId, ownerKey, shareId }, state.rule, shownFilter, offered && state.mode)

  const { current, movedText } = downloadTo
  const downloadSelected = useCallback((folder?: string) => run(async () => {
    const destDir = folder ?? current?.path
    const res = await request('share:read-selection', { spaceId, ownerKey, shareId, rule: JSON.stringify(live.current.rule), destDir })
    if ('mirrored' in res) return
    const relPaths = res.relPaths ?? []
    if (res.started > 0) {
      startDownloadBatch(scopeKey, relPaths, res.bytes ?? 0)
      markSeeded(relPaths)
    }
    const text = batchToastText({ results: [res], moved: destDir ? movedText(destDir) : null, t })
    if (text) toast.info(text, { id: downloadToToastId(spaceId) })
    end()
  }, 'transferFailed'), [run, current, movedText, spaceId, ownerKey, shareId, scopeKey, markSeeded, t, toast, end])

  const batch = useDownloadBatch(scopeKey)
  const recent = batch !== null && batchIsRecent(batch)
  // Only a browse folder downloads by hand: a mirror's own sync is not the user's to cancel here.
  const progress = useMemo(() => (offered ? deriveShareProgress({
    rows,
    bytesOf: (row) => rowBytesOnDevice(row, getDecoration(row.relPath)),
    batch,
    recent,
  }) : null), [offered, rows, getDecoration, batch, recent])
  useRetireBatch(scopeKey, batch, progress)
  const cancelAll = useCancelAll(scopeKey, progress)

  // No top box over nothing: a listing with no file has no column to open.
  const selectAll = offered && shownTotal > 0 ? {
    open: state.mode,
    state: state.mode ? folderBoxState(state.rule, '', needle) : 'off' as const,
    label: t(needle ? 'batch.selectAllMatching' : 'batch.selectAll', { count: shownTotal }),
    onToggle: () => { select(TOP_BOX, 'toggle') },
  } : null

  return {
    selection,
    selectAll,
    selecting: offered && state.mode,
    summary,
    matchingCount: shownTotal,
    downloadSelected,
    deselectHidden,
    end,
    progress,
    cancelAll,
  }
}
