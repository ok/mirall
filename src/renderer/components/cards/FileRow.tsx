// One file in a list: a loose file on the space screen, or a file in a folder share's tree. The tile,
// the lane and the action strip are one; what differs by kind is the row's identity, the owner line a
// loose file carries, the tree's leading gutter, and whether the owner may withdraw one file. On a
// listing that offers selection the row names itself for the delegated row-body click, and while
// the column is open it draws its box in that column.
import { memo, useState, useEffect, useId, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { formatSize, getFileIcon, fileName } from '../../format/utils.js'
import { errorCodeToI18nKey } from '../../errors/error-messages.js'
import { deriveRowView } from '../../model/row-view.js'
import { recipientSummary } from '../../model/file-recipients.js'
import type { FileEntry, ShareFileRow, SpaceMember, PeerDownloadSummary, FileRecipient } from '../../types/types.js'
import type { Decoration } from '../../types/ui.js'
import type { DownloadTo } from '../../hooks/useDownloadTo.js'
import FileName from '../primitives/FileName.js'
import Icon from '../primitives/Icon.js'
import RowLane from './RowLane.js'
import ActionLane, { type ActionLaneProps } from './ActionLane.js'
import PeerDownloadDropdown from './PeerDownloadDropdown.js'
import SelectBox from '../batch/SelectBox.js'
import { noteTipUse } from '../../ipc/tip-notes.js'
import { TIP_NOTE } from '../../../shared/contract/tips.js'

/** The row's box while the column is open: where it sits, whether it is ticked, and its name. */
export interface RowSelectionBox {
  depth: number
  selected: boolean
  label: string
}

interface FileRowShared {
  /** This row's live transfer frame. */
  decoration: Decoration | null
  /** The download was just requested and no decoration has arrived yet. */
  seeded: boolean
  /** The row is one of our own files: it reads "Shared by you" and lists who has it. */
  isOwn: boolean
  spaceId: string
  members: SpaceMember[]
  downloadSummary: PeerDownloadSummary | null
  recipients: FileRecipient[]
  onPause: (transferId: string) => void
  onCancel: (transferId: string) => void
  /** The space's Download-to state: the menu a row's Download opens, and where a copy is. */
  downloadTo?: DownloadTo
  /** Set when the listing offers selection: the key a row-body click selects by. */
  selectKey?: string
  /** The box in the selection column; null while the column is closed. */
  selection?: RowSelectionBox | null
  onSelect?: (key: string, shift: boolean) => void
}

export interface LooseFileRowProps extends FileRowShared {
  kind: 'loose'
  file: FileEntry
  /** No folder: the row's own, or the space's when it has none. */
  onDownload: (file: FileEntry, folder?: string) => void
  onReveal: (file: FileEntry) => void
  onUnshare: (file: FileEntry) => void
  onCancelPublish: (file: FileEntry) => void
  /** Re-point an own file whose folder is gone at a file the user picks. */
  onLocate: (file: FileEntry) => void
}

export interface ShareFileRowProps extends FileRowShared {
  kind: 'share'
  file: ShareFileRow
  /** The name shown in the tree; the full relative path stays the accessible name. */
  displayName: string
  /** False on a mirrored folder, whose rows sync themselves. */
  manualControls: boolean
  /** The row sits in a flat list rather than a folder's tree, so it takes no leading gutter. */
  flat?: boolean
  ownerKey: string
  /** No folder: the row's own, or the space's when it has none. */
  onDownload: (relPath: string, folder?: string) => void
  onReveal: (relPath: string) => void
}

export type FileRowProps = LooseFileRowProps | ShareFileRowProps

interface RowIdentity {
  /** The key the row's verbs and lookups take: the drive path, or the path in the share. */
  key: string
  name: string
  shownName?: string
  rowName: string
  ownerKey: string
}

function rowIdentity(props: FileRowProps): RowIdentity {
  if (props.kind === 'loose') {
    const name = fileName(props.file.path)
    return { key: props.file.path, name, rowName: name, ownerKey: props.file.owner.publicKey }
  }
  const { relPath } = props.file
  return { key: relPath, name: relPath, shownName: props.displayName, rowName: props.displayName || relPath, ownerKey: props.ownerKey }
}

// The table offers pause, cancel, discard and dismiss only on a row with a transfer, so the
// transfer verbs need no fallback of their own. Resume and Retry name no folder: a file under way
// keeps its own. A pick of the space's own folder names none either, so the download takes the
// space's folder and, when that is unreachable, waits on it instead of being refused as a new choice.
function actionLane(props: FileRowProps): ActionLaneProps {
  const { isOwn } = props
  const downloadMenu = props.downloadTo?.menu
  const current = props.downloadTo?.current?.path
  const chosen = (folder?: string) => (folder === current ? undefined : folder)
  const { transferId } = props.file
  const stop = () => { if (transferId) props.onCancel(transferId) }
  const transfer = { pause: () => { if (transferId) props.onPause(transferId) }, cancel: stop, discard: stop, dismiss: stop }
  if (props.kind === 'loose') {
    const { file, onDownload, onReveal, onUnshare, onCancelPublish, onLocate } = props
    const fetch = () => onDownload(file)
    return {
      row: file,
      downloadMenu,
      context: { isOwn, manualControls: true, ownerFileVerbs: true },
      verbs: { ...transfer, download: (folder) => onDownload(file, chosen(folder)), resume: fetch, retry: fetch, reveal: () => onReveal(file), unshare: () => onUnshare(file), 'cancel-publish': () => onCancelPublish(file), locate: () => onLocate(file) },
    }
  }
  const { file, manualControls, onDownload, onReveal } = props
  const fetch = () => onDownload(file.relPath)
  return {
    row: file,
    downloadMenu,
    context: { isOwn, manualControls, ownerFileVerbs: false },
    verbs: { ...transfer, download: (folder) => onDownload(file.relPath, chosen(folder)), resume: fetch, retry: fetch, reveal: () => onReveal(file.relPath) },
  }
}

/** Who shared a loose file; a folder file's owner is the folder's. */
function ownerLine(props: FileRowProps, t: TFunction): string | null {
  if (props.kind !== 'loose') return null
  const { owner, sharedByCount } = props.file
  const also = sharedByCount && sharedByCount > 0 ? t('file.alsoSharedBy', { count: sharedByCount }) : ''
  return t('file.sharedBy', { name: owner?.displayName || t('file.unknownOwner') }) + also
}

interface FileRowMetaProps {
  size: number
  owner: string | null
  place: string | null
  error: string | null
}

// The error rides the meta line rather than a line of its own, so a failed row keeps its resting
// height. The line truncates; the alert holds the whole message as one node either way.
function FileRowMeta({ size, owner, place, error }: FileRowMetaProps) {
  return (
    <p className="text-xs text-on-surface-variant mt-0.5 truncate">
      {[formatSize(size), owner, place].filter(Boolean).join(' • ')}
      {error && (
        <>
          {' • '}
          <span role="alert" className="text-error">{error}</span>
        </>
      )}
    </p>
  )
}

// The icon tile; an own file whose folder is gone wears the missing folder card's warning dot.
function FileTile({ fileKey, missing }: { fileKey: string, missing: boolean }) {
  const tile = (
    <div className="w-12 h-12 bg-surface-container-high rounded-lg flex items-center justify-center shrink-0">
      <Icon name={getFileIcon(fileKey)} className="text-accent" />
    </div>
  )
  if (!missing) return tile
  return (
    <div className="relative w-12 h-12 shrink-0">
      {tile}
      <div className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-warning text-on-warning flex items-center justify-center border-2 border-surface-container-lowest">
        <Icon name="warning" size={12} />
      </div>
    </div>
  )
}

// The row's name and the line under it. The owner of a file whose folder is gone reads why in place
// of the size line, as on a missing folder's card; a member keeps the size line and reads below it
// that the owner's copy is out of reach. A failed row carries its error on the size line.
function FileRowText({ props, id }: { props: FileRowProps, id: RowIdentity }) {
  const { t } = useTranslation()
  const { t: tErr } = useTranslation('errors')
  const { file, isOwn } = props
  const missing = file.status === 'source-missing'
  const error = file.status === 'error' ? tErr(errorCodeToI18nKey(file.errorCode)) : null
  const hint = (key: string) => <p className="text-xs text-on-surface-variant mt-0.5 truncate">{t(key)}</p>
  if (missing && isOwn) return <><FileName name={id.name} displayName={id.shownName} className="font-bold text-accent" />{hint(props.kind === 'share' ? 'file.notCopiedBackHint' : 'file.sourceMissingHint')}</>
  return (
    <>
      <FileName name={id.name} displayName={id.shownName} className="font-bold text-accent" />
      <FileRowMeta size={file.size} owner={ownerLine(props, t)} place={isOwn ? null : props.downloadTo?.rowPlace(file) ?? null} error={error} />
      {missing && hint('file.sourceMissingMemberHint')}
    </>
  )
}

// A folder file in its tree takes the tree's leading gutter; in a flat list it does not.
const inTree = (props: FileRowProps) => props.kind === 'share' && !props.flat

// A selected row keeps the lift fill, so the state is not carried by the box alone.
const RESTING = 'bg-surface-container-lowest dark:bg-surface-container-low hover:bg-surface-container-highest dark:hover:bg-surface-container-highest hover:[--control-hover:var(--lifted-control-hover)]'
const SELECTED = 'bg-surface-container-highest [--control-hover:var(--lifted-control-hover)]'

function FileRow(props: FileRowProps) {
  const { t } = useTranslation()
  const { kind, file, decoration, seeded, isOwn, spaceId, members, downloadSummary, recipients, selectKey, selection, onSelect } = props
  const id = rowIdentity(props)
  const view = deriveRowView(file, decoration, downloadSummary, { isOwn, seeded })

  const holders = useMemo(
    () => (isOwn ? recipientSummary({ recipients, contentHash: file.hash, members, ownerKey: id.ownerKey }) : null),
    [isOwn, recipients, file.hash, members, id.ownerKey],
  )

  // The dropdown is gated on whichever toggle the lane shows — the peer list, or the recipients on the
  // resting lane — so it can't orphan when a competing progress branch wins the lane.
  const [showDownloaders, setShowDownloaders] = useState(false)
  const reactId = useId()
  const dropdownId = `peer-downloads-${reactId}`
  const listable = view.peerListActive || (holders !== null && view.lane === 'rest')
  useEffect(() => {
    if (!listable) setShowDownloaders(false)
  }, [listable])

  const tree = inTree(props)
  const selected = selection?.selected === true
  const ownMissing = isOwn && file.status === 'source-missing'

  return (
    <div
      className={`group @container/row relative rounded-xl transition-colors ${selected ? SELECTED : RESTING}`}
      data-select-key={selectKey}
      data-selected={selected || undefined}
    >
      {selection && selectKey && onSelect && (
        <SelectBox
          depth={selection.depth}
          checked={selection.selected}
          label={selection.label}
          onChange={(_next, shift) => onSelect(selectKey, shift)}
        />
      )}
      <div className="flex items-center p-5">
        {tree && <span className="w-5 shrink-0" aria-hidden="true" />}
        <div role="none" title={id.name} className={`flex items-center gap-4 min-w-0 flex-grow${tree ? ' ml-4' : ''}`}>
          <FileTile fileKey={id.key} missing={ownMissing} />
          <div className="min-w-0 flex-grow">
            <FileRowText props={props} id={id} />
            {view.statusHintKey && <p className="text-xs text-on-surface-variant mt-1">{t(view.statusHintKey)}</p>}
          </div>
        </div>
        <RowLane
          view={view}
          rowName={id.rowName}
          kind={kind}
          members={members}
          downloadSummary={downloadSummary}
          recipients={holders}
          showDownloaders={showDownloaders}
          onToggleDownloaders={() => {
            if (!showDownloaders) noteTipUse(TIP_NOTE.RECIPIENTS_OPENED)
            setShowDownloaders((v) => !v)
          }}
          dropdownId={dropdownId}
        />
        <ActionLane {...actionLane(props)} />
      </div>
      {listable && showDownloaders && (
        // The dropdown lines up with the icon tile, so in a tree it takes the leading gutter's indent.
        <div className={`pb-2${tree ? ' pl-9' : ''}`}>
          <PeerDownloadDropdown
            id={dropdownId}
            spaceId={spaceId}
            path={id.key}
            members={members}
            recipients={isOwn ? recipients : []}
            contentHash={file.hash}
            ownerKey={id.ownerKey}
          />
        </div>
      )}
    </div>
  )
}

type PropBag = Record<string, string | number | boolean | object | null | undefined>

function sameBox(a: RowSelectionBox | null | undefined, b: RowSelectionBox | null | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.depth === b.depth && a.selected === b.selected && a.label === b.label
}

// memo against the decoration heartbeat (src/renderer/hooks/README.md): every prop is identity-stable
// — `file` reconciled, `members` memoized, decoration/downloadSummary/recipients per-path Map values,
// the handlers stable — and the action lane's props are built inside, never passed in. The box is
// the one prop rebuilt per render, so it is compared by its fields.
function sameProps(prev: FileRowProps, next: FileRowProps): boolean {
  const a = prev as object as PropBag
  const b = next as object as PropBag
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    if (key === 'selection') continue
    if (a[key] !== b[key]) return false
  }
  return sameBox(prev.selection, next.selection)
}

export default memo(FileRow, sameProps)
