import test from 'brittle'
import { transferCounts, filterTransfers, orderTransferSpaces, downloadsNotShown, spaceTransferSummary, transferBulkVerb, needsAttention } from '../../src/renderer/model/transfers-view.js'

const dl = (status) => ({ kind: 'loose', shareId: '__loose__', ownerKey: 'o', folder: null, file: { path: '/' + status, status } })
const serve = (path) => ({ spaceId: 's', path, peers: ['p'], bytes: 0, total: 0, pausedKeys: [], waitingKeys: [], shareId: '__loose__', size: 1 })
const mirror = (state) => ({ shareId: 'm-' + state, ownerKey: 'o', ownerName: 'Maya', name: state, state, faultCode: null, blocked: 0 })
const tally = (statuses) => statuses.reduce((counts, s) => ({ ...counts, [s]: (counts[s] ?? 0) + 1 }), {})
const space = (spaceId, statuses, serving = [], mirrors = [], downloadCounts = tally(statuses)) => ({ spaceId, downloads: statuses.map(dl), downloadCounts, serving: serving.map(serve), mirrors: mirrors.map(mirror) })

const SPACES = [
  space('dailies', ['downloading', 'downloading', 'waiting'], ['/luts.zip']),
  space('rebrand', ['paused-interrupted'], ['/guide.pdf']),
  space('finance', ['error']),
  space('idle', ['paused-offline']),
]

test('counts follow the three kinds a transfer can be', (t) => {
  t.alike(transferCounts(SPACES), { all: 8, downloading: 3, sending: 2, attention: 3 })
  t.alike(transferCounts([]), { all: 0, downloading: 0, sending: 0, attention: 0 })
})

test('paused, owner-offline and failed downloads need attention; moving ones do not', (t) => {
  for (const s of ['paused-interrupted', 'paused-offline', 'error']) t.ok(needsAttention(s), s)
  for (const s of ['downloading', 'waiting', 'verifying']) t.absent(needsAttention(s), s)
})

test('a filter keeps its rows and drops the spaces it empties', (t) => {
  t.alike(filterTransfers(SPACES, 'all').map((s) => s.spaceId), ['dailies', 'rebrand', 'finance', 'idle'])
  const downloading = filterTransfers(SPACES, 'downloading')
  t.alike(downloading.map((s) => s.spaceId), ['dailies'])
  t.is(downloading[0].downloads.length, 3)
  t.is(downloading[0].serving.length, 0, 'a sent file is not a download')
  const sending = filterTransfers(SPACES, 'sending')
  t.alike(sending.map((s) => [s.spaceId, s.downloads.length, s.serving.length]), [['dailies', 0, 1], ['rebrand', 0, 1]])
  t.alike(filterTransfers(SPACES, 'attention').map((s) => s.spaceId), ['rebrand', 'finance', 'idle'])
})

test('spaces that need the user come first, then by name', (t) => {
  const names = { dailies: 'Studio Dailies', rebrand: 'Northwind', finance: 'Finance', idle: 'Archive' }
  const ordered = orderTransferSpaces(SPACES, (id) => names[id])
  t.alike(ordered.map((s) => s.spaceId), ['idle', 'finance', 'rebrand', 'dailies'])
})

test('a space line counts its transfers, and what is paused or failed apart', (t) => {
  t.alike(spaceTransferSummary(SPACES[0]), { transfers: 4, paused: 0, failed: 0 })
  t.alike(spaceTransferSummary(SPACES[1]), { transfers: 2, paused: 1, failed: 0 })
  t.alike(spaceTransferSummary(SPACES[2]), { transfers: 1, paused: 0, failed: 1 })
})

test('Pause All while something moves, Resume All once only paused downloads are left', (t) => {
  t.is(transferBulkVerb(SPACES), 'pause')
  t.is(transferBulkVerb([SPACES[1], SPACES[2]]), 'resume')
  t.is(transferBulkVerb([SPACES[3]]), null, 'a download waiting for its owner resumes by itself')
  t.is(transferBulkVerb([space('s', [], ['/a'])]), null, 'sending is not paused from here')
  t.is(transferBulkVerb([]), null)
})

// A folder and a file in the same state are counted the same way, in every figure the page shows.
const FOLDERS = [
  space('dailies', ['downloading'], [], ['syncing']),
  space('family', [], [], ['waiting', 'paused']),
  space('archive', [], [], ['fault']),
]

test('a mirrored folder is counted as a file in the same state is', (t) => {
  t.alike(transferCounts(FOLDERS), { all: 5, downloading: 2, sending: 0, attention: 3 })
  t.alike(spaceTransferSummary(FOLDERS[0]), { transfers: 2, paused: 0, failed: 0 })
  t.alike(spaceTransferSummary(FOLDERS[1]), { transfers: 2, paused: 2, failed: 0 }, 'waiting for the owner reads as paused')
  t.alike(spaceTransferSummary(FOLDERS[2]), { transfers: 1, paused: 0, failed: 1 })
})

test('the filters and the order of spaces treat a folder as a file', (t) => {
  const downloading = filterTransfers(FOLDERS, 'downloading')
  t.alike(downloading.map((s) => [s.spaceId, s.downloads.length, s.mirrors.length]), [['dailies', 1, 1]])
  const attention = filterTransfers(FOLDERS, 'attention')
  t.alike(attention.map((s) => [s.spaceId, s.mirrors.map((m) => m.state)]), [['family', ['waiting', 'paused']], ['archive', ['fault']]])
  t.alike(filterTransfers(FOLDERS, 'sending'), [], 'a mirrored folder is never sent from here')
  t.alike(orderTransferSpaces(FOLDERS, (id) => id).map((s) => s.spaceId), ['archive', 'family', 'dailies'])
})

test('Pause Downloads and Resume Downloads reach mirrored folders', (t) => {
  t.is(transferBulkVerb([space('a', [], [], ['syncing'])]), 'pause')
  t.is(transferBulkVerb([space('a', [], [], ['paused'])]), 'resume')
  t.is(transferBulkVerb([space('a', [], [], ['paused', 'syncing'])]), 'pause', 'while anything moves')
  t.is(transferBulkVerb([space('a', [], [], ['waiting'])]), null, 'a folder waiting for its owner resumes by itself')
  t.is(transferBulkVerb([space('a', [], [], ['fault'])]), null)
})

// The worker sends a bounded number of rows of each state, and how many there are.
test('REGRESSION (FIX-TRANSFERS-MANY: figures counted from the rows sent): every figure counts the downloads the list leaves out', (t) => {
  const many = [space('big', ['downloading', 'waiting', 'error'], [], [], { downloading: 3, waiting: 30000, error: 20, 'paused-interrupted': 4 })]
  t.alike(transferCounts(many), { all: 30027, downloading: 30003, sending: 0, attention: 24 })
  t.alike(spaceTransferSummary(many[0]), { transfers: 30027, paused: 4, failed: 20 })
  t.is(downloadsNotShown(many[0]), 30024)
  const attention = filterTransfers(many, 'attention')
  t.alike([attention[0].downloads.length, downloadsNotShown(attention[0])], [1, 23], 'a filter counts only what it keeps')
  t.is(downloadsNotShown(filterTransfers([space('s', ['waiting'], ['/a'])], 'sending')[0]), 0)
  t.is(transferBulkVerb([space('s', [], [], [], { 'paused-interrupted': 2 })]), 'resume')
})
