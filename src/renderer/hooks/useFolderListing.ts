// A folder share's listing, held as the pages in view. The window never holds the whole folder:
// each open folder is read one page at a time (share:list-folder), the worker filters and counts,
// and the list is laid out from each folder's file count rather than from its rows.
//
// The query store keeps each page as its own entry. A page is read when it comes into view and is
// not read again for a change in the share: the hook asks what changed since its token
// (share:changes, model/folder-follow.js), lays the changed rows over the pages that hold them, and
// reads again only the pages in view of a folder where a file or subfolder came or went. The
// share's own numbers are the one read every change still costs. A page scrolled away goes stale
// and is read again when it comes back. A page that comes back incomplete (the owner went quiet
// mid-read) never replaces a complete one: the never-blank rule, per page.
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { invalidateKey, keyOf, peek, subscribeKey } from '../store/query-store.js'
import { FOLDER_PAGE_SIZE, LIST_FOLDER as TYPE, useHeldPages, useListingFollow, type PageArgs } from './useFollowedPages.js'
import { buildSegments, itemAt, pageOffset, pagesInRange, parentOf, type RowItem, type Segment } from '../model/folder-rows.js'
import { isTerminalListingError, type ListingError } from '../model/folder-pages.js'
import { needleOf } from '../../shared/contract/selection-rule.js'
import { useFolderExpansion } from './useFolderExpansion.js'
import type { ShareFileRow } from '../types/types.js'
import type { ShareFolderListing } from '../../shared/contract/responses.js'

export { FOLDER_PAGE_SIZE }
const NO_SEGMENTS: Segment[] = []

/** A row of the list, resolved against what has been read: a file not read yet has no entry. */
export type ListedRow =
  | Exclude<RowItem, { kind: 'file' }>
  | (Extract<RowItem, { kind: 'file' }> & { entry: ShareFileRow | null })

export function useFolderListing(spaceId: string, ownerKey: string, shareId: string) {
  const [filter, setFilter] = useState('')
  // The typed value stays responsive; the listing follows a frame behind.
  const wanted = useDeferredValue(filter).trim()
  const ready = Boolean(spaceId && shareId && ownerKey)
  const scopes = useMemo(() => [{ kind: 'share-files' as const, spaceId, shareId }], [spaceId, shareId])
  const argsOf = useCallback(
    (dir: string, offset: number, term: string, limit = FOLDER_PAGE_SIZE): PageArgs => ({ spaceId, ownerKey, shareId, dir, filter: term, offset, limit }),
    [spaceId, ownerKey, shareId],
  )
  const version = useRef(0)
  const held = useHeldPages(argsOf)
  const { kept, read } = held
  // The term on screen is the last one whose top folder has been read: a new term keeps the old
  // list up until its own first answer, instead of blanking the pane on every keystroke.
  const [shown, setShown] = useState(wanted)
  if (shown !== wanted && read('', 0, wanted)) setShown(wanted)
  const [range, setRange] = useState<readonly [number, number]>([0, 0])

  const top = read('', 0, shown)
  // The share's own numbers, whatever the filter shows: the header, the tiles and a mirror's strip.
  const numbers = read('', 0, '', 0)
  const expansion = useFolderExpansion(shareId, {
    needle: needleOf(shown),
    matches: top ? top.total : null,
    topFolders: shown === '' && top ? top.folders : null,
  })
  const { isExpanded } = expansion

  // `version.current` moves with every store notification: it is what makes the layout follow the pages.
  const stamp = version.current
  const layout = useMemo(
    () => (ready ? buildSegments((dir) => read(dir, 0, shown), isExpanded) : { segments: NO_SEGMENTS, length: 0 }),
    [ready, read, shown, isExpanded, stamp],
  )

  const pages = useMemo(() => {
    const list = pagesInRange(layout.segments, range[0], range[1], FOLDER_PAGE_SIZE).map((p) => argsOf(p.dir, p.offset, shown))
    list.push(argsOf('', 0, shown), argsOf('', 0, '', 0))
    if (wanted !== shown) list.push(argsOf('', 0, wanted))
    const byKey = new Map(list.map((args) => [keyOf(TYPE, args), args]))
    return { byKey, sig: [...byKey.keys()].sort().join('\n') }
  }, [layout.segments, range, argsOf, shown, wanted])
  const pagesRef = useRef(pages)
  pagesRef.current = pages

  const subscribe = useCallback((notify: () => void) => {
    if (!ready) return () => {}
    const bump = () => { version.current += 1; notify() }
    const offs = [...pagesRef.current.byKey.keys()].map((key) => subscribeKey(key, bump))
    return () => { for (const off of offs) off() }
    // `pages.sig` is the set of keys: the subscription follows it, not the object that carries it.
  }, [ready, pages.sig])
  useSyncExternalStore(subscribe, () => version.current, () => version.current)

  const [, redraw] = useState(0)
  const share = useMemo(() => ({ spaceId, ownerKey, shareId }), [spaceId, ownerKey, shareId])
  const onAnswer = useCallback(() => { version.current += 1; redraw((n) => n + 1) }, [])
  useListingFollow({ ready, share, term: shown, scopes, pages: pagesRef, held, onAnswer })

  // A folder's pages are view state: a term that left the screen, and a folder that was left, drop
  // theirs from the store, which would otherwise keep every page ever scrolled past.
  const ofShare = useCallback(
    (key: string) => key.startsWith(TYPE + '?') && key.includes(`&shareId=${shareId}&`) && key.endsWith(`&spaceId=${spaceId}`),
    [spaceId, shareId],
  )
  useEffect(() => {
    const terms = ['', shown, wanted].map((term) => `&filter=${term}&limit=`)
    for (const key of invalidateKey((key) => ofShare(key) && !terms.some((term) => key.includes(term)))) kept.current.delete(key)
  }, [ofShare, shown, wanted])
  useEffect(() => {
    const held = kept.current
    return () => {
      held.clear()
      invalidateKey(ofShare)
    }
  }, [ofShare])

  const rowAt = useCallback((index: number): ListedRow | null => {
    const item = itemAt(layout.segments, index)
    if (!item || item.kind !== 'file') return item
    const page = read(item.dir, pageOffset(item.at, FOLDER_PAGE_SIZE), shown)
    return { ...item, entry: page?.entries[item.at - page.offset] ?? null }
  }, [layout.segments, read, shown])

  /** Where a file sits in its folder, among the pages that have been read; -1 when it is in none. */
  const placeOf = useCallback((relPath: string): number => {
    const dir = parentOf(relPath)
    const count = read(dir, 0, shown)?.count ?? 0
    for (let offset = 0; offset < count; offset += FOLDER_PAGE_SIZE) {
      const page = read(dir, offset, shown)
      const at = page ? page.entries.findIndex((entry) => entry.relPath === relPath) : -1
      if (page && at >= 0) return page.offset + at
    }
    return -1
  }, [read, shown])

  const entryOf = useCallback((relPath: string): ShareFileRow | null => {
    const at = placeOf(relPath)
    return at < 0 ? null : read(parentOf(relPath), pageOffset(at, FOLDER_PAGE_SIZE), shown)?.entries[at % FOLDER_PAGE_SIZE] ?? null
  }, [placeOf, read, shown])

  const topSnapshot = ready ? peek<ShareFolderListing>(keyOf(TYPE, argsOf('', 0, shown))) : null
  const failure = (topSnapshot?.error ?? null) as ListingError | null
  const terminal = isTerminalListingError(failure)
  // A gone share clears the list; any other failure keeps what is on screen and shows only when
  // there is nothing to look at.
  const error = terminal || (failure && !top) ? failure : null
  const onRange = useCallback((first: number, last: number) => {
    setRange((prev) => (prev[0] === first && prev[1] === last ? prev : [first, last]))
  }, [])

  return {
    filter,
    setFilter,
    /** The term the list on screen was filtered by. */
    shownFilter: shown,
    segments: terminal ? NO_SEGMENTS : layout.segments,
    length: terminal ? 0 : layout.length,
    rowAt,
    placeOf,
    entryOf,
    onRange,
    top: terminal ? null : top,
    numbers: terminal ? null : numbers,
    loading: ready && !top && !failure,
    error,
    ...expansion,
  }
}

export type FolderListing = ReturnType<typeof useFolderListing>
