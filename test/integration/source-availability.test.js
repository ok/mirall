import test from 'brittle'
import b4a from 'b4a'
import fs from 'bare-fs'
import path from 'bare-path'
import crypto from 'hypercore-crypto'
import { freshPeer } from '../helpers/store.js'
import { waitFor } from '../helpers/bare-poll.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { getLocalPublicKeyHex } from '../../src/shared/spaces/profile.js'
import { createOwnedMount } from '../../src/shared/folders/mount-store.js'
import { MOUNT_STATUS } from '../../src/shared/contract/statuses.js'
import { PEER_FRAME } from '../../src/shared/contract/peer-frames.js'
import { LOOSE_SHARE_ID } from '../../src/shared/transfer/transfer-id.js'
import { serveIndex } from '../../src/shared/transfer/overlay/overlay-serve-index.js'
import { initOverlay, teardownOverlay } from '../../src/shared/transfer/overlay/overlay-instance.js'
import { initDownloads } from '../../src/shared/transfer/files.js'
import { initPendingTransfers } from '../../src/shared/transfer/pending-transfers.js'
import { initLoosePublish, looseShareFile, looseSources, looseUnavailablePaths } from '../../src/shared/transfer/overlay/loose-publish.js'
import { sweepOwnedPresence } from '../../src/shared/transfer/overlay/overlay-maintenance.js'
import { connectedPeers, socketToPeers, socketMsgHandlers, spaceTopics, resetRegistries } from '../../src/shared/network/swarm-registries.js'
import {
  initSourceAvailability, resetSourceAvailability, handleSourcesUnavailableFrame, announceSourcesUnavailable,
  sendSourcesUnavailableTo, forgetSourceClaims, ownerSourceMissing, ownerFolderMissing, ownerLooseMissing,
  setLooseUnavailableReader,
} from '../../src/shared/network/source-availability.js'

// An owner tells the members of a space which of its sources it cannot read right now. A member
// keeps the newest snapshot each owner sent, and only for that owner's own rows.

const hex = () => b4a.toString(crypto.randomBytes(32), 'hex')
const SPACE = 'space-a'

function wire(t) {
  const emitted = []
  const back = []
  initSourceAvailability({
    getIpc: () => ({ emit: (name, payload) => emitted.push({ name, payload }) }),
    onSourceBack: (ownerKey, spaceId) => back.push({ ownerKey, spaceId }),
  })
  spaceTopics.set(SPACE, hex())
  t.teardown(() => { resetSourceAvailability(); resetRegistries() })
  return { emitted, back }
}

// A socket on which `profileKey` passed the identity binding.
function socketOf(profileKey) {
  const socket = { id: hex() }
  socketToPeers.set(socket, new Set([profileKey]))
  return socket
}

const frame = (profileKey, seq, { shares = [], loose = [], spaceId = SPACE } = {}) =>
  ({ type: PEER_FRAME.SOURCES_UNAVAILABLE, profileKey, spaceId, seq, shares, loose })

test('a snapshot from the authenticated owner marks its folders and loose files, and pokes the listings that change', (t) => {
  const { emitted } = wire(t)
  const owner = hex()
  handleSourcesUnavailableFrame(socketOf(owner), frame(owner, 1, { shares: ['nas'], loose: ['grade.mov'] }))
  t.ok(ownerSourceMissing(owner, SPACE, LOOSE_SHARE_ID, 'grade.mov'), 'the loose file')
  t.absent(ownerSourceMissing(owner, SPACE, LOOSE_SHARE_ID, 'other.mov'), 'not the rest')
  t.ok(ownerSourceMissing(owner, SPACE, 'nas', 'any/file.txt'), 'every file of the folder')
  t.ok(ownerFolderMissing(owner, SPACE, 'nas'), 'and the folder')
  t.absent(ownerSourceMissing(owner, 'space-b', 'nas', 'x'), 'only in the space it named')
  t.alike(emitted.map((e) => [e.name, e.payload.shareId ?? null]).sort(), [
    ['event:share-files-updated', LOOSE_SHARE_ID],
    ['event:share-files-updated', 'nas'],
    ['event:shares-updated', null],
  ])
})

test('a claim speaks only for its sender: a frame naming another owner, or on a socket that did not bind it, is dropped', (t) => {
  wire(t)
  const owner = hex()
  const other = hex()
  handleSourcesUnavailableFrame(socketOf(other), frame(owner, 1, { shares: ['nas'] }))
  t.absent(ownerFolderMissing(owner, SPACE, 'nas'), 'a co-member cannot describe the owner\'s folder')
  handleSourcesUnavailableFrame(socketOf(other), frame(other, 1, { shares: ['nas'] }))
  t.absent(ownerFolderMissing(owner, SPACE, 'nas'), 'its own claim is filed under itself, never the owner')
  t.ok(ownerFolderMissing(other, SPACE, 'nas'))
})

test('REGRESSION (a peer could make this device keep claims without end): a snapshot for a space we are not in is dropped', (t) => {
  const { emitted } = wire(t)
  const owner = hex()
  const socket = socketOf(owner)
  for (let i = 0; i < 50; i++) handleSourcesUnavailableFrame(socket, frame(owner, 1, { spaceId: 'made-up-' + i, shares: ['nas'], loose: ['grade.mov'] }))
  t.absent(ownerFolderMissing(owner, 'made-up-0', 'nas'), 'nothing is kept')
  t.is(emitted.length, 0, 'and no screen is told')
  handleSourcesUnavailableFrame(socket, frame(owner, 1, { shares: ['nas'] }))
  t.ok(ownerFolderMissing(owner, SPACE, 'nas'), 'our own space still counts')
})

test('an older snapshot never replaces a newer one, and a newer empty one clears it and resumes what waited', (t) => {
  const { back } = wire(t)
  const owner = hex()
  const socket = socketOf(owner)
  handleSourcesUnavailableFrame(socket, frame(owner, 5, { loose: ['grade.mov'] }))
  handleSourcesUnavailableFrame(socket, frame(owner, 4))
  t.ok(ownerLooseMissing(owner, SPACE).has('grade.mov'), 'the stale empty snapshot is ignored')
  t.is(back.length, 0)
  handleSourcesUnavailableFrame(socket, frame(owner, 6))
  t.is(ownerLooseMissing(owner, SPACE).size, 0, 'cleared')
  t.alike(back, [{ ownerKey: owner, spaceId: SPACE }], 'the source coming back re-drives the owner\'s downloads')
})

test('a snapshot that changes nothing pokes nothing', (t) => {
  const { emitted } = wire(t)
  const owner = hex()
  const socket = socketOf(owner)
  handleSourcesUnavailableFrame(socket, frame(owner, 1, { loose: ['a.mov'] }))
  emitted.length = 0
  handleSourcesUnavailableFrame(socket, frame(owner, 2, { loose: ['a.mov'] }))
  t.is(emitted.length, 0)
})

test('a malformed snapshot is dropped whole', (t) => {
  wire(t)
  const owner = hex()
  const socket = socketOf(owner)
  for (const bad of [
    { ...frame(owner, 1), shares: 'nas' },
    { ...frame(owner, 1), loose: [42] },
    { ...frame(owner, 1), loose: [''] },
    { ...frame(owner, 1), loose: ['x'.repeat(5000)] },
    { ...frame(owner, 1), loose: Array.from({ length: 5000 }, (_, i) => 'f' + i) },
    { ...frame(owner, 1.5) },
    { ...frame(owner, 1), spaceId: 7 },
  ]) handleSourcesUnavailableFrame(socket, bad)
  t.absent(ownerSourceMissing(owner, SPACE, LOOSE_SHARE_ID, 'x'.repeat(5000)))
  t.is(ownerLooseMissing(owner, SPACE).size, 0)
})

test('the owner\'s presence lapsing takes its claims with it', (t) => {
  wire(t)
  const owner = hex()
  handleSourcesUnavailableFrame(socketOf(owner), frame(owner, 1, { shares: ['nas'] }))
  forgetSourceClaims(owner, SPACE)
  t.absent(ownerFolderMissing(owner, SPACE, 'nas'))
})

// === Owner side ===

// A member connected in the space, recording what reaches it.
function memberIn(spaceId) {
  const sent = []
  const socket = { id: hex() }
  socketMsgHandlers.set(socket, { send: (s) => sent.push(JSON.parse(s)) })
  const key = hex()
  connectedPeers.set(key, { socket, spaces: new Map([[spaceId, {}]]) })
  return { key, sent: () => sent.filter((f) => f.type === PEER_FRAME.SOURCES_UNAVAILABLE) }
}

async function ownerSetup(t) {
  const ctx = await freshPeer(t)
  await initDownloads()
  await initPendingTransfers()
  const space = await createSpace('Aurora')
  serveIndex.reset()
  looseSources.clear()
  await initOverlay()
  initLoosePublish({ ipc: ctx.fake.ipc, onSourcesChanged: announceSourcesUnavailable })
  setLooseUnavailableReader(looseUnavailablePaths)
  wire(t)
  t.teardown(async () => { serveIndex.reset(); await teardownOverlay() })
  return { ...ctx, spaceId: space.spaceId }
}

test('the owner announces a loose file whose folder went away, and its return, to the members of the space', async (t) => {
  const ctx = await ownerSetup(t)
  const member = memberIn(ctx.spaceId)
  const volume = path.join(ctx.tmpDir('src'), 'volume')
  fs.mkdirSync(volume, { recursive: true })
  fs.writeFileSync(path.join(volume, 'grade.mov'), 'frames')
  await looseShareFile(ctx.spaceId, path.join(volume, 'grade.mov'), 'grade.mov')

  fs.renameSync(volume, volume + '-away')
  await sweepOwnedPresence()
  await waitFor(() => member.sent().length === 1, 5000, { label: 'the snapshot' })
  const [gone] = member.sent()
  t.is(gone.profileKey, getLocalPublicKeyHex(), 'signed as the owner')
  t.is(gone.spaceId, ctx.spaceId)
  t.alike(gone.loose, ['grade.mov'])
  t.alike(gone.shares, [])

  fs.renameSync(volume + '-away', volume)
  await sweepOwnedPresence()
  await waitFor(() => member.sent().length === 2, 5000, { label: 'the return' })
  const back = member.sent()[1]
  t.alike(back.loose, [], 'an empty snapshot says it is back')
  t.ok(back.seq > gone.seq, 'and orders after the first')
})

test('the owner names a folder whose root is gone, sends nothing when nothing changed, and always answers a handshake', async (t) => {
  const ctx = await ownerSetup(t)
  const member = memberIn(ctx.spaceId)
  await createOwnedMount({ spaceId: ctx.spaceId, shareId: 'nas', mountPath: '/Volumes/NAS/Projects', ignore: [], createdAt: Date.now(), status: MOUNT_STATUS.MOUNT_POINT_GONE })
  await createOwnedMount({ spaceId: ctx.spaceId, shareId: 'local', mountPath: ctx.tmpDir('local'), ignore: [], createdAt: Date.now(), status: MOUNT_STATUS.ACTIVE })

  announceSourcesUnavailable(ctx.spaceId)
  await waitFor(() => member.sent().length === 1, 5000, { label: 'the snapshot' })
  t.alike(member.sent()[0].shares, ['nas'], 'only the folder that is gone')

  announceSourcesUnavailable(ctx.spaceId)
  await new Promise((resolve) => setTimeout(resolve, 200))
  t.is(member.sent().length, 1, 'an unchanged snapshot is not re-sent')

  sendSourcesUnavailableTo(member.key, ctx.spaceId)
  await waitFor(() => member.sent().length === 2, 5000, { label: 'the handshake answer' })
  t.alike(member.sent()[1].shares, ['nas'], 'after a handshake the snapshot is sent whatever was sent before')
})

test('REGRESSION (a return nobody was told of): a member told at its handshake hears that the source is back', async (t) => {
  const ctx = await ownerSetup(t)
  const first = memberIn(ctx.spaceId)
  const volume = path.join(ctx.tmpDir('src'), 'volume')
  fs.mkdirSync(volume, { recursive: true })
  fs.writeFileSync(path.join(volume, 'grade.mov'), 'frames')
  await looseShareFile(ctx.spaceId, path.join(volume, 'grade.mov'), 'grade.mov')
  const away = () => fs.renameSync(volume, volume + '-away')
  const back = () => fs.renameSync(volume + '-away', volume)

  away()
  await sweepOwnedPresence()
  await waitFor(() => first.sent().length === 1, 5000, { label: 'the first absence' })
  back()
  await sweepOwnedPresence()
  await waitFor(() => first.sent().length === 2, 5000, { label: 'the first return' })

  resetRegistries()
  away()
  await sweepOwnedPresence()
  const second = memberIn(ctx.spaceId)
  sendSourcesUnavailableTo(second.key, ctx.spaceId)
  await waitFor(() => second.sent().length === 1, 5000, { label: 'the snapshot after the handshake' })
  t.alike(second.sent()[0].loose, ['grade.mov'])

  back()
  await sweepOwnedPresence()
  await waitFor(() => second.sent().length === 2, 5000, { label: 'the return is announced' })
  t.alike(second.sent()[1].loose, [])
})
