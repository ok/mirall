// What the folder list asks for, and whose each row is (LOCAL/dev-machine only — spawns a real
// Electron GUI process). Mounts the REAL useFolderListing and <FolderTree> over a canned share of
// well over a thousand rows, with `rowAt` counted between them, and holds two things at once:
//
//   1. a render that changed nothing asks for the rows in view and not for every row of the folder
//      (REGRESSION (FIX-TREE-ROWS: every progress frame and scroll step walked the whole folder));
//   2. no commit ever draws a row under another row's key. The list remembers a row's measured
//      height, its focus and its element by that key, so a key kept past the change that moved the
//      row gives all three to the wrong file. A MutationObserver reads every commit's keys back
//      from React and compares them with what the row shows, through files coming, going and being
//      renamed above the view, a page landing in view and out of it, a subfolder opening and
//      closing, a filter, and another folder and space.
import './harness-bootstrap.js'
import { useCallback, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../src/renderer/platform/i18n.js'
import FolderTree, { type TreeSelection } from '../../src/renderer/components/folder/FolderTree.js'
import { ToastProvider } from '../../src/renderer/components/toast/ToastProvider.js'
import { useFolderListing } from '../../src/renderer/hooks/useFolderListing.js'
import type { ShareFileRow } from '../../src/renderer/types/types.js'

interface HarnessConfig {
  shareFiles: ShareFileRow[]
  rpcDelayMs: number
  delayTypes: string[]
  replies: Record<string, (params: { shareId: string }) => unknown>
}

declare global {
  interface Window {
    __fake: { SPACE_ID: string, SHARE_ID: string, OWNER_PK: string, SELF_PK: string }
    __fakeEmit: (frame: object) => void
    __results: object
  }
}

const ROW_PX = 88
const TALL_PX = 140
const GAP_PX = 8
const TOP_FILES = 1400
const { SPACE_ID, SHARE_ID, OWNER_PK } = window.__fake

const file = (relPath: string, extra: Partial<ShareFileRow> = {}): ShareFileRow => ({
  relPath, size: 1_000_000, hash: 'h'.repeat(64), mtime: 0, status: 'remote', localPath: null, ...extra,
})
const clip = (n: number) => `Clip_${String(n).padStart(4, '0')}${n % 7 === 3 ? '_tall' : ''}.mov`

// The share the canned worker answers from. `Sub` is small, so opening it moves the rows below it
// by less than the view and a focused row stays in the document.
let files = [
  ...Array.from({ length: 4 }, (_, i) => file(`Sub/part_${i}.wav`)),
  ...Array.from({ length: TOP_FILES }, (_, i) => file(clip(i))),
]
const cfg: HarnessConfig = {
  get shareFiles() { return files },
  rpcDelayMs: 0,
  delayTypes: ['share:list-folder'],
  replies: { 'share:changes': () => answer() },
}
;(window as unknown as { __HARNESS_CFG: HarnessConfig }).__HARNESS_CFG = cfg

let token = 0
let changed: { rows: ShareFileRow[], relisted: string[] } | null = null
function answer() {
  const due = changed
  changed = null
  token += 1
  return {
    token: String(token), kind: token === 1 ? 'unknown' : 'rows', rows: due?.rows ?? [], folders: [], relisted: due?.relisted ?? [],
    total: files.length, totalBytes: files.length * 1e6, onDevice: 0, onDeviceBytes: 0,
  }
}
function tell(next: { rows?: ShareFileRow[], relisted?: string[] }, shareId = SHARE_ID) {
  changed = { rows: next.rows ?? [], relisted: next.relisted ?? [] }
  window.__fakeEmit({ type: 'event:reconcile', scope: { kind: 'share-files', spaceId: SPACE_ID, shareId } })
}

let asked = 0
let listing: ReturnType<typeof useFolderListing>
let rerender: () => void
let show: (spaceId: string, shareId: string) => void
let selected: ReadonlySet<string> = new Set()

const noop = () => {}
const none = () => null
const STABLE = {
  isOwn: false, manualControls: true, members: [], getDownloadSummary: none, getRecipients: () => [], getDecoration: none,
  isSeeded: () => false, onDownload: noop, onReveal: noop, onPause: noop, onCancel: noop, ownerKey: OWNER_PK,
}

function Folder({ spaceId, shareId }: { spaceId: string, shareId: string }) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [, setTick] = useState(0)
  const [on, setOn] = useState<ReadonlySet<string>>(() => new Set())
  listing = useFolderListing(spaceId, OWNER_PK, shareId)
  rerender = () => setTick((n) => n + 1)
  selected = on
  const { rowAt } = listing
  const counted = useCallback((index: number) => { asked += 1; return rowAt(index) }, [rowAt])
  const selection: TreeSelection = {
    mode: true,
    fileOn: (relPath) => on.has(relPath),
    folderState: () => 'off',
    selectable: () => true,
    select: () => false,
    onBox: (id) => setOn((prev) => new Set(prev).add(id)),
  }
  return (
    <div ref={scrollRef} id="pane" className="relative overflow-y-auto pl-14" style={{ height: 800 }}>
      {listing.length > 0 && (
        <FolderTree {...STABLE} spaceId={spaceId} selection={selection} length={listing.length} rowAt={counted} onRange={listing.onRange} onToggle={listing.toggle} scrollRef={scrollRef} />
      )}
    </div>
  )
}

function Harness() {
  const [at, setAt] = useState({ spaceId: SPACE_ID, shareId: SHARE_ID })
  show = (spaceId, shareId) => setAt({ spaceId, shareId })
  return <Folder key={`${at.spaceId}/${at.shareId}`} {...at} />
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const frames = async (n: number) => { for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(r)) }
async function until(what: string, holds: () => boolean, ms = 8000) {
  const end = Date.now() + ms
  while (!holds()) {
    if (Date.now() > end) throw new Error('never happened: ' + what)
    await sleep(20)
  }
}

const pane = () => document.getElementById('pane') as HTMLElement
const items = () => [...document.querySelectorAll<HTMLElement>('#pane [role=listitem]')]
const indexOf = (el: HTMLElement) => Number(el.dataset.index)
const box = (relPath: string) => document.querySelector<HTMLInputElement>(`[data-select-key="${relPath}"] input[type=checkbox], [role=listitem]:has([data-select-key="${relPath}"]) input[type=checkbox]`)

/** What a row shows, in the words of its key; null for a placeholder, which shows no file. */
function shown(el: HTMLElement): string | null {
  const row = el.querySelector<HTMLElement>('[data-select-key]')
  if (row) return 'file:' + row.dataset.selectKey
  if (el.querySelector('button[aria-expanded]')) return 'folder:' + el.querySelector<HTMLElement>('[title]')?.title
  return null
}
function reactKey(el: HTMLElement): string {
  const slot = Object.keys(el).find((k) => k.startsWith('__reactFiber$'))
  return String((el as unknown as Record<string, { key: string }>)[slot ?? '']?.key)
}

const misnamed: string[] = []
let step = ''
let commits = 0
function readCommit() {
  commits += 1
  for (const el of items()) {
    const key = reactKey(el)
    const shows = shown(el)
    if (shows === null ? !/^(unread|pending):/.test(key) : key !== shows) misnamed.push(`${step}: row ${indexOf(el)} shows ${shows ?? 'a placeholder'} under ${key}`)
  }
}

/** The rows the list should have, from the share and what is open. */
function expected(filter = ''): string[] {
  const kept = files.filter((f) => f.relPath.toLowerCase().includes(filter)).map((f) => f.relPath)
  const order = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare
  const inside = kept.filter((p) => p.includes('/')).sort(order)
  const open = inside.length > 0 && listing.isExpanded('Sub')
  return [...(inside.length ? ['folder:Sub'] : []), ...(open ? inside : []).map((p) => 'file:' + p), ...kept.filter((p) => !p.includes('/')).sort(order).map((p) => 'file:' + p)]
}

const wrong: string[] = []
const check = (what: string, ok: boolean) => { if (!ok) wrong.push(`${step}: ${what}`) }

/** Waits for the list to show the right rows, then holds each to its place and its own height. */
async function settled(filter = '') {
  const want = expected(filter)
  const right = () => items().length > 0 && listing.length === want.length && items().every((el) => shown(el) === want[indexOf(el)])
  await until(`${step}: the right rows`, right).catch((err: Error) => { wrong.push(err.message) })
  await frames(4)
  const rows = items().sort((a, b) => indexOf(a) - indexOf(b))
  const top = (el: HTMLElement) => el.getBoundingClientRect().top
  rows.forEach((el, i) => {
    check(`row ${indexOf(el)} has its own height`, Math.abs(el.offsetHeight - (shown(el)?.includes('_tall') ? TALL_PX : ROW_PX)) <= 2)
    if (i > 0) check(`row ${indexOf(el)} starts where the one above ends`, Math.abs(top(el) - top(rows[i - 1]) - rows[i - 1].offsetHeight - GAP_PX) <= 1)
  })
}

async function jumpTo(relPath: string) {
  pane().scrollTop = expected().indexOf('file:' + relPath) * (ROW_PX + GAP_PX)
  await frames(3)
}
async function jumpToRow(relPath: string) {
  for (let i = 0; i < 40 && !box(relPath); i++) {
    if (i === 0) await jumpTo(relPath)
    else {
      const at = expected().indexOf('file:' + relPath)
      pane().scrollTop += (at - indexOf(items()[0]) - 8) * (ROW_PX + GAP_PX)
    }
    await sleep(60)
  }
  box(relPath)?.scrollIntoView({ block: 'center' })
  await frames(4)
}

/** How many rows were asked for per render, over `n` renders that change nothing. */
async function askedPer(n: number, act: () => void) {
  asked = 0
  for (let i = 0; i < n; i++) { act(); await frames(2) }
  return Math.round(asked / n)
}

const HELD = clip(700)
let heldBox: HTMLInputElement | null = null
function heldStill() {
  check('the focused row kept its element', heldBox !== null && box(HELD) === heldBox)
  check('and the focus', document.activeElement === heldBox)
  check('and the selection', selected.has(HELD) && heldBox?.checked === true)
}

async function rowsMoveAboveTheView() {
  step = 'select'
  await jumpToRow(HELD)
  await settled()
  heldBox = box(HELD)
  heldBox?.focus()
  heldBox?.click()
  await frames(3)
  heldStill()
  const changes: [string, () => void][] = [
    ['added above', () => { files = [...files, file('Added_1_tall.mov'), file('Added_2.mov'), file('Added_3.mov')] }],
    ['removed above', () => { files = files.filter((f) => f.relPath !== 'Added_2.mov' && f.relPath !== clip(2)) }],
    ['renamed in view', () => { files = files.map((f) => (f.relPath === clip(701) ? file('Clip_0701_renamed_tall.mov') : f)) }],
    ['sorted elsewhere', () => { files = files.map((f) => (f.relPath === clip(699) ? file('Zz_last.mov') : f.relPath === 'Added_3.mov' ? file('Clip_0700a_tall.mov') : f)) }],
  ]
  for (const [name, change] of changes) {
    step = name
    change()
    tell({ relisted: [''] })
    await settled()
    heldStill()
  }
  step = 'changed in place'
  const next = file(HELD, { size: 7_500_000_000 })
  files = files.map((f) => (f.relPath === HELD ? next : f))
  tell({ rows: [next] })
  await until('the new size', () => /7\.5\s*GB/.test(heldBox?.closest('[role=listitem]')?.textContent ?? '')).catch((err: Error) => { wrong.push(err.message) })
  heldStill()
}

async function subfolderToggles() {
  for (const name of ['closed above', 'opened above']) {
    step = name
    listing.toggle('Sub')
    await frames(3)
    await settled()
    heldStill()
  }
  step = 'toggled in view'
  pane().scrollTop = 0
  await settled()
  const button = document.querySelector<HTMLButtonElement>('#pane button[aria-expanded]')
  button?.focus()
  for (const open of ['false', 'true']) {
    button?.click()
    await frames(3)
    await settled()
    check('the disclosure kept the focus', document.activeElement === button && button?.getAttribute('aria-expanded') === open)
  }
}

async function pagesLand() {
  step = 'page lands in view'
  cfg.rpcDelayMs = 300
  await jumpTo(clip(1150))
  check('placeholders hold the place', items().some((el) => shown(el) === null))
  await settled()
  step = 'page lands out of view'
  await jumpTo(clip(350))
  check('the page was not read yet', items().every((el) => shown(el) === null))
  // The page scrolled to answers first, so nothing else brings the late page to the list.
  cfg.rpcDelayMs = 50
  pane().scrollTop = 0
  await sleep(700)
  cfg.rpcDelayMs = 1500
  await jumpTo(clip(350))
  check('what landed meanwhile is shown at once', items().some((el) => shown(el) !== null))
  cfg.rpcDelayMs = 0
  await settled()
}

async function filterAndSwitch() {
  step = 'filtered'
  listing.setFilter('clip_07')
  await settled('clip_07')
  pane().scrollTop = 0
  await settled('clip_07')
  check('the selection is still drawn', box(HELD)?.checked === true)
  step = 'filter cleared'
  listing.setFilter('')
  await settled()
  const before = files
  for (const [name, spaceId, shareId] of [['another folder', SPACE_ID, 'share2'], ['another space', 'space2', 'share2'], ['back again', SPACE_ID, SHARE_ID]]) {
    step = name
    files = name === 'back again' ? before : Array.from({ length: 300 }, (_, i) => file(`${name}_${i}.mov`))
    show(spaceId, shareId)
    await frames(2)
    await settled()
  }
}

async function run() {
  await until('the first rows', () => items().some((el) => shown(el) !== null))
  const list = document.getElementById('root') as HTMLElement
  new MutationObserver(readCommit).observe(list, { childList: true, subtree: true, attributes: true, characterData: true })
  step = 'opened'
  await settled()
  const drawn = items().length
  const idle = await askedPer(10, () => rerender())
  const scrolling = await askedPer(10, () => { pane().scrollTop += 30 })
  await rowsMoveAboveTheView()
  await subfolderToggles()
  await pagesLand()
  await filterAndSwitch()
  // Twice the rows drawn covers a render the list asks for itself after measuring.
  const bounded = Math.max(idle, scrolling) <= drawn * 4
  window.__results = {
    rows: TOP_FILES, drawn, idle, scrolling, bounded, commits, misnamed: [...new Set(misnamed)], wrong,
    pass: bounded && commits > 50 && misnamed.length === 0 && wrong.length === 0, error: null,
  }
}

const style = document.createElement('style')
style.textContent = `#pane [role=listitem]:has([data-select-key*="_tall"]) > * { min-height: ${TALL_PX}px }`
document.head.append(style)
createRoot(document.getElementById('root') as HTMLElement).render(<ToastProvider><Harness /></ToastProvider>)
run().catch((err: Error) => { window.__results = { pass: false, error: `${step}: ${err.message}` } })
