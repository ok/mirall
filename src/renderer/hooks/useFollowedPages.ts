// The pages of one folder share as the list holds them, and how they stay current: the two halves
// useFolderListing is built on. A page is read when it comes into view; after that the share is
// followed by asking what changed (share:changes, model/folder-follow.js), so a change costs the
// rows it touched and not a read of every page in view.
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { keyOf, peek, readQuery, rereadQuery, subscribeHint } from '../store/query-store.js'
import { request } from '../ipc/ipc.js'
import { createFolderFollow, createListingFollower, heldPage, type HeldPage, type Reread } from '../model/folder-follow.js'
import type { ScopePattern } from '../../shared/contract/scope.js'
import type { ShareFolderListing } from '../../shared/contract/responses.js'

export const LIST_FOLDER = 'share:list-folder'
export const FOLDER_PAGE_SIZE = 100
const COALESCE_MS = 750

// A type alias, so it is also the store's plain record of params.
export type PageArgs = { spaceId: string, ownerKey: string, shareId: string, dir: string, filter: string, offset: number, limit: number }
export type PagesInView = MutableRefObject<{ byKey: Map<string, PageArgs>, sig: string }>

// A page of the term that is followed. The share's numbers (limit 0) are not: the store reads
// them on every change, which is the one read a change still costs.
const follows = (args: { filter: string, limit: number }, term: string | null) => args.limit !== 0 && args.filter === term

/**
 * The held pages and the read that resolves one: the store's answer folded over the page held
 * (never blank), covered by the changes the follower has for it.
 */
export function useHeldPages(argsOf: (dir: string, offset: number, term: string, limit?: number) => PageArgs) {
  const kept = useRef(new Map<string, HeldPage>())
  // The term whose changes are followed, with what has arrived for it.
  const following = useRef({ term: null as string | null, follow: createFolderFollow() })
  // When the read in flight for a page started, on the follower's count.
  const starts = useRef(new Map<string, number>())
  const read = useCallback((dir: string, offset: number, term: string, limit = FOLDER_PAGE_SIZE): ShareFolderListing | null => {
    const args = argsOf(dir, offset, term, limit)
    const key = keyOf(LIST_FOLDER, args)
    const held = kept.current.get(key)
    const raw = peek<ShareFolderListing>(key).data ?? null
    const { follow, term: followed } = following.current
    const next = heldPage(held, raw, { follow, covers: follows(args, followed), startedAt: starts.current.get(key) })
    if (held?.raw !== raw) starts.current.delete(key)
    if (next && next !== held) kept.current.set(key, next)
    return next ? next.page : null
  }, [argsOf])
  return { kept, following, starts, read }
}

interface FollowOpts {
  ready: boolean
  share: { spaceId: string, ownerKey: string, shareId: string }
  /** The term on screen: its pages are the ones followed. */
  term: string
  scopes: ScopePattern[]
  pages: PagesInView
  held: ReturnType<typeof useHeldPages>
  /** Called when an answer arrived, so the list is laid out again. */
  onAnswer: () => void
}

/**
 * Reads the pages that come into view and follows the term on screen. The pages of that term wait
 * for the follower's first answer: a reader takes its token before the pages it follows, or a
 * change between the two is in neither.
 */
export function useListingFollow({ ready, share, term, scopes, pages, held, onAnswer }: FollowOpts) {
  const { spaceId, ownerKey, shareId } = share
  const { kept, following, starts } = held
  const fetched = useRef(new Set<string>())
  const [followed, setFollowed] = useState<string | null>(null)
  const arrived = useRef(onAnswer)
  arrived.current = onAnswer

  // Only a page that has just come into view is read: reading it again on every scroll would
  // re-read the whole view per frame.
  useEffect(() => {
    if (!ready) return
    const now = new Set<string>()
    for (const [key, args] of pages.current.byKey) {
      const followedPage = follows(args, term)
      if (followedPage && followed !== term) continue
      now.add(key)
      if (fetched.current.has(key)) continue
      if (followedPage) starts.current.set(key, following.current.follow.stamp())
      readQuery(LIST_FOLDER, args, args.limit === 0 ? scopes : null, { coalesceMs: COALESCE_MS })
    }
    fetched.current = now
  }, [ready, pages, pages.current.sig, scopes, followed, term, following, starts])

  useEffect(() => {
    if (!ready) return
    const reread = (due: Reread, follow: ReturnType<typeof createFolderFollow>) => {
      for (const [key, args] of pages.current.byKey) {
        if (!follows(args, term) || !fetched.current.has(key)) continue
        if (due !== 'all' && !due.includes(args.dir)) continue
        starts.current.set(key, follow.stamp())
        rereadQuery(LIST_FOLDER, args)
      }
    }
    const oldestInView = (newest: number) => {
      let oldest = newest
      for (const key of pages.current.byKey.keys()) oldest = Math.min(oldest, kept.current.get(key)?.upTo ?? newest)
      return oldest
    }
    const follower = createListingFollower({
      ask: (since) => request('share:changes', { spaceId, ownerKey, shareId, filter: term, since }),
      reread,
      oldestInView,
      onAnswer: () => {
        setFollowed(term)
        arrived.current()
      },
    })
    following.current = { term, follow: follower.follow }
    starts.current.clear()
    // Nothing held was read under this follower: everything it brings is newer.
    for (const page of kept.current.values()) page.upTo = -1
    setFollowed(null)
    follower.start()
    const off = subscribeHint(scopes, follower.hint)
    return () => {
      off()
      follower.stop()
    }
  }, [ready, spaceId, ownerKey, shareId, term, scopes, pages, kept, following, starts])
}
