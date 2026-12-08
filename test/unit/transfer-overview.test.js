import test from 'brittle'
import { downloadRowFor, groupTransfers, mirrorRowFor, mirrorTransferState } from '../../src/shared/transfer/transfer-overview.js'
import { LOOSE_SHARE_ID } from '../../src/shared/transfer/transfer-id.js'

const OWNER = 'o'.repeat(64)
const HASH = 'h'.repeat(64)
const loose = (over = {}) => ({ filePath: '/reel.mov', relPath: 'reel.mov', shareId: LOOSE_SHARE_ID, ownerKey: OWNER, total: 1000, contentHash: HASH, bytesTransferred: 400, ...over })
const folder = (over = {}) => ({ filePath: '/Dailies/day 04/reel.mov', relPath: 'day 04/reel.mov', shareId: 'share-1', ownerKey: OWNER, total: 1000, contentHash: HASH, bytesTransferred: 0, ...over })
const facts = (over = {}) => ({ phase: null, ownerOnline: true, ownerName: 'Maya', ...over })

test('a loose download is the row its space lists, keyed by its drive path', (t) => {
  const d = downloadRowFor('s1', loose(), facts({ phase: 'active' }))
  t.is(d.kind, 'loose')
  t.is(d.folder, null)
  t.is(d.file.path, '/reel.mov')
  t.is(d.file.status, 'downloading')
  t.is(d.file.size, 1000)
  t.is(d.file.pendingBytes, 400)
  t.is(d.file.transferId, 's1|' + LOOSE_SHARE_ID + '|reel.mov')
  t.alike(d.file.owner, { displayName: 'Maya', publicKey: OWNER })
})

test('a folder download names its folder and keeps the path inside it', (t) => {
  const d = downloadRowFor('s1', folder(), facts({ phase: 'waiting' }))
  t.is(d.kind, 'share')
  t.is(d.folder, 'Dailies')
  t.is(d.file.relPath, 'day 04/reel.mov')
  t.is(d.file.status, 'waiting')
  t.is(d.file.transferId, 's1|share-1|day 04/reel.mov')
})

test('a row with no slot reads paused, by whether its owner is reachable', (t) => {
  t.is(downloadRowFor('s1', loose(), facts()).file.status, 'paused-interrupted')
  t.is(downloadRowFor('s1', loose(), facts({ ownerOnline: false })).file.status, 'paused-offline')
})

test('a failed row carries its error code', (t) => {
  const d = downloadRowFor('s1', loose({ errorCode: 'TRANSFER_STALLED' }), facts())
  t.is(d.file.status, 'error')
  t.is(d.file.errorCode, 'TRANSFER_STALLED')
})

// A click the owner has not hashed yet is a wait on their indexing, which the page leaves out.
test('a row still waiting for its owner to hash the file is not a transfer', (t) => {
  const intent = loose({ contentHash: undefined, total: 0, bytesTransferred: 0 })
  t.is(downloadRowFor('s1', intent, facts()), null, 'owner online: preparing')
  t.is(downloadRowFor('s1', intent, facts({ ownerOnline: false })), null, 'owner offline: not available')
})

test('transfers group by space, and a file only waited on is not being sent', (t) => {
  const a = downloadRowFor('s1', loose(), facts({ phase: 'active' }))
  const b = downloadRowFor('s2', folder(), facts({ phase: 'active' }))
  const serve = (spaceId, path, peers) => ({ spaceId, path, peers, bytes: 0, total: 0, pausedKeys: [], waitingKeys: [], shareId: LOOSE_SHARE_ID, size: 10 })
  const groups = groupTransfers({
    downloads: [{ spaceId: 's1', download: a }, { spaceId: 's2', download: b }],
    serving: [serve('s2', '/a.zip', ['p1']), serve('s3', '/b.zip', ['p1', 'p2']), serve('s1', '/hashing.zip', [])],
    mirrors: [{ spaceId: 's3', mirror: mirrorRowFor(mount(), mirrorFacts()) }],
  })
  t.alike(groups.map((g) => g.spaceId), ['s1', 's2', 's3'])
  t.alike(groups.map((g) => g.downloads.length), [1, 1, 0])
  t.alike(groups.map((g) => g.serving.length), [0, 1, 1], 'the waited-on file is left out')
  t.alike(groups.map((g) => g.mirrors.length), [0, 0, 1])
})

const mount = (over = {}) => ({ shareId: 'share-m', ownerKey: OWNER, enabled: true, status: 'active', lastError: null, ...over })
const mirrorFacts = (over = {}) => ({ name: 'Dailies', ownerName: 'Maya', recordState: 'syncing', mayFetch: true, blocked: 0, ...over })
const stateOf = (m, f) => mirrorTransferState({ mount: mount(m), ...mirrorFacts(f) })

test('a mirrored folder is a transfer while its last pass left files missing', (t) => {
  t.is(stateOf(), 'syncing')
  t.is(stateOf({}, { recordState: 'synced' }), null, 'a folder that is whole is not a transfer')
  t.is(stateOf({}, { recordState: null }), null, 'nor one with no record of a pass')
  t.is(stateOf({ status: 'scanning' }), 'syncing', 'the first scan is the mirror at work')
  t.is(stateOf({}, { mayFetch: false }), 'waiting', 'its owner cannot be reached')
})

test('a paused mirror is listed only when it was short of files as it was paused', (t) => {
  t.is(stateOf({ enabled: false, status: 'paused', pausedIncomplete: true }, { recordState: 'paused' }), 'paused')
  t.is(stateOf({ enabled: false, status: 'paused', pausedIncomplete: false }, { recordState: 'paused' }), null)
  t.is(stateOf({ enabled: false, status: 'paused' }, { recordState: 'paused' }), null, 'a pause that recorded nothing')
  t.is(stateOf({ enabled: false, status: 'mount-point-gone', pausedIncomplete: true }, { recordState: 'paused' }), 'paused')
})

test('a mirror stopped by a local fault, or left with only files it gave up on, has stopped', (t) => {
  t.is(stateOf({ enabled: false, status: 'paused-enospc', pausedIncomplete: false }, { recordState: 'paused' }), 'fault', 'a fault outranks the pause it caused')
  t.is(stateOf({ status: 'paused-error' }), 'fault', 'a scan fault leaves the mirror enabled')
  t.is(stateOf({}, { blocked: 2 }), 'fault')
  t.is(stateOf({}, { blocked: 2, recordState: 'synced' }), null, 'a count left over from an earlier pass')
})

test('a mirror row names its folder and owner, and the reason it stopped', (t) => {
  t.alike(mirrorRowFor(mount(), mirrorFacts()), { shareId: 'share-m', ownerKey: OWNER, ownerName: 'Maya', name: 'Dailies', state: 'syncing', faultCode: null, blocked: 0 })
  t.is(mirrorRowFor(mount(), mirrorFacts({ recordState: 'synced' })), null)
  const full = mirrorRowFor(mount({ enabled: false, status: 'paused-enospc' }), mirrorFacts({ recordState: 'paused', blocked: 3 }))
  t.alike([full.state, full.faultCode, full.blocked], ['fault', 'TRANSFER_DISK_FULL', 0], 'a status with no reason names itself')
  const io = mirrorRowFor(mount({ enabled: false, status: 'paused-error', lastError: 'TRANSFER_PERMISSION' }), mirrorFacts({ recordState: 'paused' }))
  t.is(io.faultCode, 'TRANSFER_PERMISSION')
  const stuck = mirrorRowFor(mount(), mirrorFacts({ blocked: 2 }))
  t.alike([stuck.state, stuck.faultCode, stuck.blocked], ['fault', null, 2])
})
