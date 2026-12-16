import test from 'brittle'
import { pausedStatusFor, pauseReasonFor, unhashedStatusFor, consumerRowStatusFor } from '../../src/shared/transfer/transfer-status.js'
import { COPY_VERDICT } from '../../src/shared/transfer/verified-copy.js'

// REGRESSION (FIX-1): a mid-index (null-hash) file must degrade preparing→unavailable when the
// owner goes offline, so a peer that quit mid-add doesn't leave the file stuck on "Preparing…".
test('unhashedStatusFor: preparing only while owner reachable', (t) => {
  t.is(unhashedStatusFor(true), 'preparing', 'owner online → still preparing')
  t.is(unhashedStatusFor(false), 'unavailable', 'owner offline → unavailable, never stuck preparing')
})

// REGRESSION (FIX-EDA-20: the paused toast blamed "sender offline" for every pause; the reason
// must follow owner presence). The removal case that used to exercise this is now terminal
// (FIX-REMOVE-1) — the predicate is pinned here directly.
test('pauseReasonFor: owner online → interrupted, offline → offline', (t) => {
  t.is(pauseReasonFor(true), 'interrupted')
  t.is(pauseReasonFor(false), 'offline')
})

test('pausedStatusFor: no pending row → null (file is not paused)', (t) => {
  t.is(pausedStatusFor({ pendingRow: null, isActive: false, ownerOnline: true }), null)
  t.is(pausedStatusFor({ pendingRow: undefined, isActive: false, ownerOnline: false }), null)
})

test('pausedStatusFor: pending row but active transfer → null (still downloading)', (t) => {
  const row = { bytesTransferred: 1234, finalPath: '/dl/a.txt' }
  t.is(pausedStatusFor({ pendingRow: row, isActive: true, ownerOnline: true }), null,
    'an in-flight transfer must not surface as paused — the row is just the durable side of it')
})

test('pausedStatusFor: pending row, no active transfer, owner online → paused-interrupted', (t) => {
  const row = { bytesTransferred: 2048, finalPath: '/dl/a.txt' }
  t.alike(
    pausedStatusFor({ pendingRow: row, isActive: false, ownerOnline: true }),
    { status: 'paused-interrupted', pendingBytes: 2048 }
  )
})

test('pausedStatusFor: pending row, no active transfer, owner offline → paused-offline', (t) => {
  const row = { bytesTransferred: 4096, finalPath: '/dl/a.txt' }
  t.alike(
    pausedStatusFor({ pendingRow: row, isActive: false, ownerOnline: false }),
    { status: 'paused-offline', pendingBytes: 4096 }
  )
})

test('pausedStatusFor: missing bytesTransferred clamps to 0 (fresh pending row, no progress yet)', (t) => {
  t.alike(
    pausedStatusFor({ pendingRow: { finalPath: '/x' }, isActive: false, ownerOnline: true }),
    { status: 'paused-interrupted', pendingBytes: 0 }
  )
})

// REGRESSION (FIX-PREP4: the republish park KEEPS the pending row — zeroed — through the owner's
// re-hash, precisely so the wait derives 'preparing' and the materialized-hash append restarts it.
// The folder path read the pending row FIRST, so that wait surfaced as an amber "Paused" row
// nobody paused, offering Resume against a content hash that no longer exists. The loose path,
// which tests the null hash first, always read it correctly — this pins the order for both.)
test('REGRESSION (FIX-PREP4): a null hash outranks the parked pending row → preparing, not paused', (t) => {
  const parked = { bytesTransferred: 0, finalPath: '/dl/a.txt' }
  t.alike(
    consumerRowStatusFor({ hashed: false, isActive: false, pendingRow: parked, ownerOnline: true }),
    { status: 'preparing' },
    "the owner is re-hashing — the row is waiting on them, not paused by us"
  )
  t.alike(
    consumerRowStatusFor({ hashed: false, isActive: false, pendingRow: parked, ownerOnline: false }),
    { status: 'unavailable' },
    'an offline owner can never complete the hash, so the placeholder degrades'
  )
})

test('consumerRowStatusFor: an in-flight fetch outranks everything and carries its bytes', (t) => {
  t.alike(
    consumerRowStatusFor({ hashed: true, isActive: true, pendingRow: { bytesTransferred: 512 }, ownerOnline: true }),
    { status: 'downloading', pendingBytes: 512 }
  )
})

test('consumerRowStatusFor: a hashed entry falls through error → paused → remote', (t) => {
  t.alike(
    consumerRowStatusFor({ hashed: true, isActive: false, pendingRow: { errorCode: 'EHASHMISMATCH' }, ownerOnline: true }),
    { status: 'error', errorCode: 'EHASHMISMATCH' }
  )
  t.alike(
    consumerRowStatusFor({ hashed: true, isActive: false, pendingRow: { bytesTransferred: 900 }, ownerOnline: true }),
    { status: 'paused-interrupted', pendingBytes: 900 }
  )
  t.alike(consumerRowStatusFor({ hashed: true, isActive: false, pendingRow: null, ownerOnline: true }), { status: 'remote' })
  t.alike(consumerRowStatusFor({ hashed: true, isActive: false, pendingRow: null, ownerOnline: false }), { status: 'unavailable' })
})

// A parked row is ZEROED, so "has partial bytes" is what separates the owner's re-hash from a
// genuinely interrupted download. Offline, the null-hash wait cannot resolve, and answering
// 'unavailable' would stand a row with bytes on disk down to no affordance at all — no Discard,
// no bytes shown — until the owner comes back.
test('consumerRowStatusFor: an offline owner cannot mask a partial — it keeps paused-offline and its bytes', (t) => {
  t.alike(
    consumerRowStatusFor({ hashed: false, isActive: false, pendingRow: { bytesTransferred: 4096 }, ownerOnline: false }),
    { status: 'paused-offline', pendingBytes: 4096 }
  )
  t.alike(
    consumerRowStatusFor({ hashed: false, isActive: false, pendingRow: { bytesTransferred: 0 }, ownerOnline: false }),
    { status: 'unavailable' },
    'a parked (zeroed) row has nothing to discard, so the frozen placeholder still wins'
  )
})

test('consumerRowStatusFor: a reachable owner mid-re-hash outranks a partial (the restart discards it)', (t) => {
  t.alike(
    consumerRowStatusFor({ hashed: false, isActive: false, pendingRow: { bytesTransferred: 4096 }, ownerOnline: true }),
    { status: 'preparing' }
  )
})

test('consumerRowStatusFor: a copy on this device outranks everything, and MODIFIED overrides the on-device spelling', (t) => {
  const base = { hashed: true, isActive: false, pendingRow: null, ownerOnline: true }
  t.alike(consumerRowStatusFor({ ...base, copyVerdict: COPY_VERDICT.VERIFIED }), { status: 'downloaded', verified: true })
  t.alike(consumerRowStatusFor({ ...base, copyVerdict: COPY_VERDICT.UNPROVEN }), { status: 'downloaded', verified: false }, 'an unproven copy is still on the device')
  t.alike(consumerRowStatusFor({ ...base, copyVerdict: COPY_VERDICT.DRIFTED }), { status: 'downloaded', verified: false })
  t.alike(consumerRowStatusFor({ ...base, copyVerdict: COPY_VERDICT.MODIFIED }), { status: 'modified', verified: false })
  t.alike(consumerRowStatusFor({ ...base, copyVerdict: COPY_VERDICT.VERIFIED, onDeviceStatus: 'synced' }), { status: 'synced', verified: true }, 'the mirror spells "here" as synced')
  t.alike(consumerRowStatusFor({ ...base, copyVerdict: COPY_VERDICT.MODIFIED, onDeviceStatus: 'synced' }), { status: 'modified', verified: false }, 'MODIFIED overrides synced too')
  t.is(consumerRowStatusFor({ ...base, copyVerdict: COPY_VERDICT.VERIFIED, isActive: true, pendingRow: { bytesTransferred: 5 } }).status, 'downloaded', 'a just-completed row: downloaded beats an active flag and its row')
  t.is(consumerRowStatusFor({ ...base, copyVerdict: COPY_VERDICT.VERIFIED, pendingRow: { errorCode: 'X' }, ownerOnline: false }).status, 'downloaded', 'downloaded beats a pending error')
  t.is(consumerRowStatusFor({ ...base, copyVerdict: COPY_VERDICT.VERIFIED, hashed: false, ownerOnline: false }).status, 'downloaded', 'downloaded beats an unhashed entry from an offline owner')
  t.is(consumerRowStatusFor({ ...base, copyVerdict: COPY_VERDICT.MODIFIED, isActive: true, pendingRow: { errorCode: 'X' }, ownerOnline: false }).status, 'modified')
})

test('REGRESSION (FIX-EDA-1: an active fetch is downloading, never paused/remote/error)', (t) => {
  for (const [pendingRow, ownerOnline] of [[{ bytesTransferred: 10 }, true], [{ bytesTransferred: 10 }, false], [{ errorCode: 'X' }, true], [null, false]]) {
    t.is(consumerRowStatusFor({ hashed: true, isActive: true, pendingRow, ownerOnline }).status, 'downloading')
  }
  t.absent(consumerRowStatusFor({ hashed: true, isActive: true, pendingRow: { errorCode: 'X' }, ownerOnline: true }).errorCode, 'an active row carries no stale error')
})

test('REGRESSION (FIX-LOOSE-OFFLINE-PARTIAL): a null-hash row with partial bytes from an offline owner keeps paused-offline for every row kind', (t) => {
  t.alike(
    consumerRowStatusFor({ copyVerdict: null, hashed: false, isActive: false, pendingRow: { bytesTransferred: 4096 }, ownerOnline: false }),
    { status: 'paused-offline', pendingBytes: 4096 },
  )
})

test('consumerRowStatusFor: the defaults leave the rungs below on-device unchanged', (t) => {
  t.alike(consumerRowStatusFor({ hashed: true, isActive: false, pendingRow: null, ownerOnline: true }), { status: 'remote' })
})

test('an active transfer parked behind the gate reads waiting, not downloading', (t) => {
  const row = { bytesTransferred: 512, finalPath: '/dl/a.txt' }
  t.alike(
    consumerRowStatusFor({ hashed: true, isActive: true, isWaiting: true, pendingRow: row, ownerOnline: true }),
    { status: 'waiting', pendingBytes: 512 },
  )
  t.is(consumerRowStatusFor({ hashed: true, isActive: true, pendingRow: row, ownerOnline: true }).status, 'downloading',
    'without the flag an active slot is downloading')
})

test('a copy on this device outranks a waiting slot', (t) => {
  const row = consumerRowStatusFor({ copyVerdict: COPY_VERDICT.VERIFIED, hashed: true, isActive: true, isWaiting: true, pendingRow: null, ownerOnline: true })
  t.is(row.status, 'downloaded')
})

// REGRESSION (FIX-DLTO-R9: a kept claim on a drive that is not connected read "Drive not
// connected" and offered Download for an owner who was offline, so nothing could fetch it.)
test('REGRESSION (FIX-DLTO-R9: detached only while the owner is online)', (t) => {
  const base = { hashed: true, isActive: false, pendingRow: null, detached: true }
  t.alike(consumerRowStatusFor({ ...base, ownerOnline: true }), { status: 'detached' })
  t.alike(consumerRowStatusFor({ ...base, ownerOnline: false }), { status: 'unavailable' },
    'an offline owner\'s file reads Not available, whatever this device once held of it')
  t.alike(consumerRowStatusFor({ ...base, ownerOnline: false, pendingRow: { bytesTransferred: 9 } }), { status: 'paused-offline', pendingBytes: 9 },
    'a partial still outranks it')
})

// A missing source is the owner saying it cannot serve the file now. Every transfer rule reads it as
// the owner being offline; only the resting status names the reason apart.
test('a missing source reads source-missing at rest, and as an offline owner for every transfer rule', (t) => {
  const base = { hashed: true, isActive: false, pendingRow: undefined, ownerOnline: true, sourceMissing: true }
  t.is(consumerRowStatusFor(base).status, 'source-missing', 'at rest')
  t.is(consumerRowStatusFor({ ...base, detached: true }).status, 'source-missing', 'above a copy on a drive that is away: nothing can be fetched')
  t.is(consumerRowStatusFor({ ...base, ownerOnline: false }).status, 'unavailable', 'an offline owner says nothing more')
  t.is(consumerRowStatusFor({ ...base, hashed: false }).status, 'source-missing', 'an unhashed entry is not left preparing')
  const partial = { bytesTransferred: 10 }
  t.alike(consumerRowStatusFor({ ...base, pendingRow: partial }), { status: 'paused-offline', pendingBytes: 10 }, 'a partial keeps its Discard')
  t.alike(consumerRowStatusFor({ ...base, hashed: false, pendingRow: partial }), { status: 'paused-offline', pendingBytes: 10 }, 'unhashed with a partial too')
  t.is(consumerRowStatusFor({ ...base, isActive: true }).status, 'downloading', 'a fetch already moving is shown as it is')
  t.is(consumerRowStatusFor({ ...base, copyVerdict: COPY_VERDICT.VERIFIED }).status, 'downloaded', 'a copy here outranks it')
  t.is(unhashedStatusFor(true, true), 'source-missing')
})
