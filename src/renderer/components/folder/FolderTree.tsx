// The folder screen's list: one flat run of rows, of which only the slice in view is in the
// document. A folder row is a disclosure button over the rows under it; a file row is a FileRow, or
// a placeholder until its page has been read. Rows outside the view do not exist for assistive
// technology, so each row says where it sits: its level, its place among its siblings and how many
// there are. While the selection column is open a folder row draws a tri-state box beside its
// button, never inside it, and a modified click on the row selects instead of expanding.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { useVirtualizer } from '@tanstack/react-virtual'
import Icon from '../primitives/Icon.js'
import Badge from '../primitives/Badge.js'
import FileName from '../primitives/FileName.js'
import FileRow from '../cards/FileRow.js'
import type { DownloadTo } from '../../hooks/useDownloadTo.js'
import type { ListedRow } from '../../hooks/useFolderListing.js'
import SelectBox from '../batch/SelectBox.js'
import { formatSize } from '../../format/utils.js'
import { badgeStyle } from '../../model/status-badge.js'
import { dirId, gestureOf, type Gesture, type TriState } from '../../model/batch-selection.js'
import type { FolderSegment } from '../../model/folder-rows.js'
import type { Decoration } from '../../types/ui.js'
import type { ShareFileRow, SpaceMember, PeerDownloadSummary, FileRecipient } from '../../types/types.js'

const NO_RECIPIENTS: FileRecipient[] = []
/** One tree level, which SelectBox undoes to land every box at the column's one x. */
const INDENT_PX = 24
const ROW_GAP_PX = 8
/** A row's height before it has been measured: a resting file or folder row. */
const ROW_ESTIMATE_PX = 88
const OVERSCAN_ROWS = 8

/** What the list needs from a listing that offers selection. Null on a listing that does not. */
export interface TreeSelection {
  mode: boolean
  /** Whether a file is ticked. */
  fileOn: (relPath: string) => boolean
  folderState: (path: string) => TriState
  /** Whether a file row is offered a box: it has something a batch can do, or a copy on this device. */
  selectable: (file: ShareFileRow) => boolean
  /** A row-body or folder-row gesture; false when it was not a selection gesture. */
  select: (id: string, gesture: Gesture) => boolean
  /** A box's click; `shift` extends the range. */
  onBox: (id: string, shift: boolean) => void
}

interface FileRowCallbacks {
  isOwn: boolean
  manualControls: boolean
  spaceId: string
  members: SpaceMember[]
  getDownloadSummary: (relPath: string) => PeerDownloadSummary | null
  getRecipients: (relPath: string, contentHash: string) => FileRecipient[]
  ownerKey: string
  getDecoration: (relPath: string) => Decoration | null
  isSeeded: (relPath: string) => boolean
  onDownload: (relPath: string, folder?: string) => void
  downloadTo?: DownloadTo
  onReveal: (relPath: string) => void
  onPause: (transferId: string) => void
  onCancel: (transferId: string) => void
  selection: TreeSelection | null
}

interface FolderTreeProps extends FileRowCallbacks {
  /** How many rows the list has, in view or not. */
  length: number
  /** Another function whenever a row may be another one, and the same function otherwise. */
  rowAt: (index: number) => ListedRow | null
  /** Reports the rows in view, so their pages are read. */
  onRange: (first: number, last: number) => void
  onToggle: (path: string) => void
  /** The pane that scrolls the list. */
  scrollRef: RefObject<HTMLElement | null>
}

function FolderRowButton({ segment, isOwn, selection, onToggle }: { segment: FolderSegment, isOwn: boolean, selection: TreeSelection | null, onToggle: (path: string) => void }) {
  const { t } = useTranslation()
  const { row, open, depth } = segment
  const meta = [t('folder.fileCountAndSize', { count: row.fileCount, size: formatSize(row.totalBytes) })]
  // An owner holds every file by definition, so the count would say nothing.
  if (!isOwn && row.onDevice > 0) meta.push(t('folder.onDeviceCount', { count: row.onDevice }))
  if (row.folderCount > 0) meta.push(t('folder.subfolderCount', { count: row.folderCount }))
  const boxState = selection?.mode ? selection.folderState(row.path) : 'off'
  const metaId = useId()
  const workId = useId()
  // A plain click is the disclosure's; a modified click is the folder row's selection gesture.
  function onClick(e: React.MouseEvent) {
    const gesture = gestureOf(e)
    if (selection && gesture !== 'toggle' && selection.select(dirId(row.path), gesture)) return
    onToggle(row.path)
  }
  return (
    <div role="none" title={row.path} className="relative">
      {selection?.mode && (
        <SelectBox
          depth={depth}
          checked={boxState === 'on' ? true : boxState === 'mixed' ? 'mixed' : false}
          label={t('batch.selectFolder', { name: row.name })}
          onChange={(_next, shift) => selection.onBox(dirId(row.path), shift)}
        />
      )}
      <button
        type="button"
        aria-expanded={open}
        aria-label={row.name}
        // A button's content is presentational, so the row names its counts and its roll-up as its
        // description: without it a screen reader hears only the folder's name.
        aria-describedby={`${metaId} ${workId}`}
        onClick={onClick}
        className={`w-full text-left group ${boxState === 'on' ? 'bg-surface-container-highest' : 'bg-surface-container-low dark:bg-surface-container-lowest'} hover:bg-surface-container-highest dark:hover:bg-surface-container-highest rounded-xl transition-colors flex items-center gap-4 p-5 focus-ring`}
      >
        <Icon
          name="chevron_right"
          size={20}
          className={`text-on-surface-variant shrink-0 transition-transform duration-200 motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}
        />
        <span className="w-12 h-12 bg-surface-container-high rounded-lg flex items-center justify-center shrink-0">
          <Icon name="folder" className="text-secondary" />
        </span>
        <span className="min-w-0 flex-grow">
          <FileName name={row.path} displayName={row.name} className="font-bold text-accent" />
          <span id={metaId} className="text-xs text-on-surface-variant mt-0.5 block truncate">{meta.join(' · ')}</span>
        </span>
        {(row.downloading > 0 || row.preparing > 0) && (
          <span id={workId} className="flex items-center gap-1.5 self-center mr-1 shrink-0">
            {row.downloading > 0 && (
              <Badge label={t('folder.downloadingCount', { count: row.downloading })} classes={badgeStyle('downloading').classes} />
            )}
            {row.preparing > 0 && (
              <Badge
                label={t(isOwn ? 'folder.addingCount' : 'folder.preparingCount', { count: row.preparing })}
                classes={badgeStyle('preparing').classes}
              />
            )}
          </span>
        )}
      </button>
    </div>
  )
}

/** A row whose page has not been read yet: it holds the row's place, and says so. */
function PlaceholderRow() {
  const { t } = useTranslation()
  return (
    <div role="status" aria-label={t('folder.loading')} className="h-[88px] rounded-xl bg-surface-container-low dark:bg-surface-container-lowest animate-pulse motion-reduce:animate-none" />
  )
}

function ListedFile({ row, file, ...rest }: { row: Extract<ListedRow, { kind: 'file' }>, file: ShareFileRow } & FileRowCallbacks) {
  const { t } = useTranslation()
  const { selection } = rest
  const name = file.relPath.slice(file.relPath.lastIndexOf('/') + 1)
  return (
    <FileRow
      kind="share"
      file={file}
      decoration={rest.getDecoration(file.relPath)}
      seeded={rest.isSeeded(file.relPath)}
      displayName={name}
      isOwn={rest.isOwn}
      manualControls={rest.manualControls}
      spaceId={rest.spaceId}
      members={rest.members}
      downloadSummary={rest.isOwn ? rest.getDownloadSummary(file.relPath) : null}
      recipients={rest.isOwn ? rest.getRecipients(file.relPath, file.hash) : NO_RECIPIENTS}
      ownerKey={rest.ownerKey}
      onDownload={rest.onDownload}
      downloadTo={rest.downloadTo}
      onReveal={rest.onReveal}
      onPause={rest.onPause}
      onCancel={rest.onCancel}
      selectKey={selection ? file.relPath : undefined}
      selection={selection?.mode && selection.selectable(file)
        ? { depth: row.depth, selected: selection.fileOn(file.relPath), label: t('space.selectNamed', { name }) }
        : null}
      onSelect={selection?.onBox}
    />
  )
}

/** A row's identity across reads, so a measured height follows the row and not its position. */
function keyOfRow(row: ListedRow | null, index: number): string {
  if (!row) return 'gone:' + index
  if (row.kind === 'folder') return 'folder:' + row.segment.row.path
  if (row.kind === 'pending') return 'pending:' + row.dir
  return row.entry ? 'file:' + row.entry.relPath : `unread:${row.dir}:${row.at}`
}

export default function FolderTree(props: FolderTreeProps) {
  const { t } = useTranslation()
  const { length, rowAt, onRange, onToggle, scrollRef, ...rest } = props
  const listRef = useRef<HTMLDivElement>(null)
  // The list starts below the pane's own top padding; the window is measured from the pane.
  const [margin, setMargin] = useState(0)
  useLayoutEffect(() => {
    const top = listRef.current?.offsetTop ?? 0
    setMargin((prev) => (prev === top ? prev : top))
  }, [])
  // The virtualizer keeps every row's key and offset until this function is another one, so it has
  // to be another one exactly when a key can differ, which is what `rowAt` promises.
  const getItemKey = useCallback((index: number) => keyOfRow(rowAt(index), index), [rowAt])
  const virtualizer = useVirtualizer({
    count: length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_ESTIMATE_PX,
    getItemKey,
    gap: ROW_GAP_PX,
    overscan: OVERSCAN_ROWS,
    scrollMargin: margin,
    // React 19 warns when a scroll event flushes inside a render; the list does not need it.
    useFlushSync: false,
  })
  const items = virtualizer.getVirtualItems()
  const first = items[0]?.index ?? 0
  const last = items[items.length - 1]?.index ?? 0
  useEffect(() => { onRange(first, last) }, [onRange, first, last])

  return (
    <div ref={listRef} role="list" aria-label={t('folder.listLabel')} className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
      {items.map((item) => {
        const row = rowAt(item.index)
        if (!row) return null
        const depth = row.kind === 'folder' ? row.segment.depth : row.depth
        const place = row.kind === 'folder'
          ? { 'aria-posinset': row.segment.pos, 'aria-setsize': row.segment.setSize }
          : row.kind === 'file' ? { 'aria-posinset': row.pos, 'aria-setsize': row.setSize } : {}
        return (
          <div
            key={item.key}
            ref={virtualizer.measureElement}
            data-index={item.index}
            role="listitem"
            aria-level={depth + 1}
            {...place}
            className="absolute top-0 left-0 w-full"
            style={{ transform: `translateY(${item.start - margin}px)`, paddingLeft: depth * INDENT_PX }}
          >
            {row.kind === 'folder' ? (
              <FolderRowButton segment={row.segment} isOwn={rest.isOwn} selection={rest.selection} onToggle={onToggle} />
            ) : row.kind === 'file' && row.entry ? (
              <ListedFile row={row} file={row.entry} {...rest} />
            ) : (
              <PlaceholderRow />
            )}
          </div>
        )
      })}
    </div>
  )
}
