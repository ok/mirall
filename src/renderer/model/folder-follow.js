// How an open folder's list follows its share without reading its pages again. The back end
// answers what changed since a token (share:changes): the changed rows are laid over the pages
// that hold them, and only a folder whose files or subfolders came or went has its pages read
// again. Pure and timer-injected, so the rules are tested without React.
//
// Two answers race here, a page and a set of changes, and either can be the older one. Every
// answer that lands gets the next number; a page remembers the number current when its read
// STARTED, and a changed row covers a page only when its answer landed after that. A row that then
// covers a page read still later is at worst one change behind, and that change is in the next
// answer: the token moves only with the answers, so nothing is skipped.
/** @import { ShareFolderListing, ShareFolderChanges, ShareFolderRow } from '../../shared/contract/responses.js' */
/** @import { ShareFileRow } from '../types/types.js' */
import { foldPage } from './folder-pages.js'

// A burst of changes the back end cannot name row by row (a first index, a large copy) is read
// again at once and then at most this often, with one last read when it settles: the share's
// numbers stay live meanwhile, and the rows in view cost one read per interval, not one per change.
export const REREAD_SPACING_MS = 3000

/** Which pages to read again: every one, or those of the named folders. @typedef {'all' | string[]} Reread */

const NUMBERS = /** @type {const} */ (['total', 'totalBytes', 'onDevice', 'onDeviceBytes'])

/**
 * The changed rows of one share and filter, and the order they arrived in.
 */
export function createFolderFollow() {
  let landed = 0
  /** @type {Map<string, { row: ShareFileRow, at: number }>} */
  const files = new Map()
  /** @type {Map<string, { row: ShareFolderRow, at: number }>} */
  const folders = new Map()
  /** @type {{ at: number, total: number, totalBytes: number, onDevice: number, onDeviceBytes: number } | null} */
  let numbers = null

  return {
    /** The number a page read starting now is given. @returns {number} */
    stamp: () => landed,
    /**
     * Takes an answer in, and says which pages it leaves to be read again.
     * @param {ShareFolderChanges} answer @returns {Reread}
     */
    take(answer) {
      landed += 1
      numbers = { at: landed, total: answer.total, totalBytes: answer.totalBytes, onDevice: answer.onDevice, onDeviceBytes: answer.onDeviceBytes }
      if (answer.kind !== 'rows') return 'all'
      for (const row of answer.rows) files.set(row.relPath, { row, at: landed })
      for (const row of answer.folders) folders.set(row.path, { row, at: landed })
      return answer.relisted
    },
    /**
     * A page with every change that landed after its read started laid over it. The same object
     * when nothing covers it, and the same row objects wherever a row is not covered.
     * @param {ShareFolderListing} page @param {number} startedAt @returns {ShareFolderListing}
     */
    cover(page, startedAt) {
      let entries = page.entries
      page.entries.forEach((row, i) => {
        const change = files.get(row.relPath)
        if (!change || change.at <= startedAt || change.row === row) return
        if (entries === page.entries) entries = page.entries.slice()
        entries[i] = change.row
      })
      let rows = page.folders
      page.folders.forEach((row, i) => {
        const change = folders.get(row.path)
        if (!change || change.at <= startedAt || change.row === row) return
        if (rows === page.folders) rows = page.folders.slice()
        rows[i] = change.row
      })
      const latest = numbers
      const counted = latest && latest.at > startedAt && NUMBERS.some((k) => latest[k] !== page[k]) ? latest : null
      if (entries === page.entries && rows === page.folders && !counted) return page
      const covered = { ...page, entries, folders: rows }
      if (counted) for (const k of NUMBERS) covered[k] = counted[k]
      return covered
    },
    /**
     * Forgets the changes no page needs: those every held page was read after.
     * @param {number} oldestStart the earliest start among the pages held
     */
    prune(oldestStart) {
      for (const [key, change] of files) if (change.at <= oldestStart) files.delete(key)
      for (const [key, change] of folders) if (change.at <= oldestStart) folders.delete(key)
    },
    /** How many changed rows are held. @returns {number} */
    size: () => files.size + folders.size,
  }
}

/** @param {Reread | null} a @param {Reread} b @returns {Reread} */
function both(a, b) {
  if (a === null) return b
  if (a === 'all' || b === 'all') return 'all'
  return [...new Set([...a, ...b])]
}

const isNothing = (/** @type {Reread} */ reread) => reread !== 'all' && reread.length === 0

/**
 * Spaces the re-reads: the first runs at once, those asked for within `spacingMs` of it run
 * together when the interval ends, which opens the next.
 * @param {{ run: (reread: Reread) => void, spacingMs?: number, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} opts
 */
export function createRereadPacer({ run, spacingMs = REREAD_SPACING_MS, setTimer = setTimeout, clearTimer = clearTimeout }) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null
  /** @type {Reread | null} */
  let waiting = null

  function open() {
    timer = setTimer(() => {
      timer = null
      if (waiting === null) return
      const due = waiting
      waiting = null
      run(due)
      open()
    }, spacingMs)
  }

  return {
    /** @param {Reread} reread */
    ask(reread) {
      if (isNothing(reread)) return
      if (timer !== null) { waiting = both(waiting, reread); return }
      run(reread)
      open()
    },
    stop() {
      if (timer !== null) clearTimer(timer)
      timer = null
      waiting = null
    },
  }
}

/**
 * Asks what changed, one ask at a time: a nudge during an ask leads to one more ask after it,
 * from the token that ask returned. An ask that fails leaves the token where it was, and its
 * answer is that anything may have changed.
 * @param {{ ask: (since: string) => Promise<ShareFolderChanges>, onAnswer: (answer: ShareFolderChanges | null) => void }} opts
 *   `onAnswer(null)` reports a failed ask.
 */
export function createChangeAsker({ ask, onAnswer }) {
  let token = ''
  let asking = false
  let again = false
  let stopped = false

  function step() {
    again = false
    Promise.resolve().then(() => ask(token)).then(settle, () => settle(null))
  }

  /** @param {ShareFolderChanges | null} answer */
  function settle(answer) {
    if (stopped) return
    if (answer) token = answer.token
    onAnswer(answer)
    if (again && !stopped) step()
    else asking = false
  }

  return {
    nudge() {
      if (stopped) return
      if (asking) { again = true; return }
      asking = true
      step()
    },
    /** Starts over from no token: the next answer says to read everything again. */
    restart() { token = '' },
    stop() { stopped = true },
  }
}

/**
 * A page as the list holds it: the store's raw answer it came from, the page to show, and how far
 * that page is up to date on the follower's count.
 * @typedef {{ raw: ShareFolderListing | null, page: ShareFolderListing, upTo: number }} HeldPage
 */

/**
 * The page to hold after the store's answer `raw`: folded over the one held (the never-blank rule),
 * then covered by the changes it does not hold yet. `held` itself when nothing moved, null when
 * there is nothing to show. `startedAt` is when the read that brought a new `raw` started; a page
 * the fold kept stays as old as it was. `covers` is false for a page the follower does not follow.
 * @param {HeldPage | undefined} held @param {ShareFolderListing | null} raw
 * @param {{ follow: ReturnType<typeof createFolderFollow>, covers: boolean, startedAt?: number }} at
 * @returns {HeldPage | null}
 */
export function heldPage(held, raw, { follow, covers, startedAt }) {
  const now = follow.stamp()
  const same = !!held && held.raw === raw
  if (held && same && (!covers || held.upTo === now)) return held
  // An answer already folded is not folded again: the page holds changes its raw answer does not.
  const folded = held && same ? held.page : foldPage(held?.page ?? null, raw)
  if (!folded) return null
  const upTo = folded === held?.page ? held.upTo : startedAt ?? held?.upTo ?? -1
  return { raw, page: covers ? follow.cover(folded, upTo) : folded, upTo: covers ? now : upTo }
}

/**
 * One term's follower: what has changed, the asking and the spaced re-reads, as one object.
 * @param {{
 *   ask: (since: string) => Promise<ShareFolderChanges>,
 *   reread: (due: Reread, follow: ReturnType<typeof createFolderFollow>) => void,
 *   oldestInView: (newest: number) => number,
 *   onAnswer: () => void,
 *   spacingMs?: number, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout,
 * }} opts `oldestInView` is the least `upTo` among the pages in view, given the newest it could be.
 */
export function createListingFollower({ ask, reread, oldestInView, onAnswer, ...pacing }) {
  const follow = createFolderFollow()
  const pacer = createRereadPacer({ run: (due) => reread(due, follow), ...pacing })
  const asker = createChangeAsker({
    ask,
    onAnswer: (answer) => {
      follow.prune(oldestInView(follow.stamp()))
      pacer.ask(answer ? follow.take(answer) : 'all')
      onAnswer()
    },
  })
  return {
    follow,
    start: () => asker.nudge(),
    /** A hint that the share changed; after a resync no earlier token means anything. @param {{ resync: boolean }} event */
    hint({ resync }) {
      if (resync) asker.restart()
      asker.nudge()
    },
    stop() {
      asker.stop()
      pacer.stop()
    },
  }
}
