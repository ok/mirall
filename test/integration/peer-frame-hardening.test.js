import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import url from 'bare-url'
import b4a from 'b4a'
import { validFrameShape, createRateLimiter } from '../../src/shared/network/handshake-guard.js'
import { getPeerFrameMaxBytes, joinRequestAvatarMaxBytes } from '../../src/shared/core/runtime-config.js'
import { NAME_MAX } from '../../src/shared/contract/limits.js'

// The intake predicate, as swarm.js spells it: a cheap UTF-16 lower bound, then the real byte count.
const rejects = (str, maxBytes) => maxBytes > 0 && (str.length > maxBytes || b4a.byteLength(str) > maxBytes)

// The cap is named in bytes, so it has to measure bytes: a frame of multi-byte characters is under
// the limit by str.length while being several times over it in UTF-8.
test('the size cap counts UTF-8 bytes, not UTF-16 units', (t) => {
  const maxBytes = 100
  const overBoth = 'x'.repeat(maxBytes + 1)
  const underCharsOverBytes = '€'.repeat(40)   // 40 UTF-16 units, 120 UTF-8 bytes

  t.ok(rejects(overBoth, maxBytes), 'a plainly oversized frame is rejected by the cheap check')
  t.ok(underCharsOverBytes.length <= maxBytes, 'this one slips past a UTF-16 length check')
  t.ok(b4a.byteLength(underCharsOverBytes) > maxBytes, 'while really being over the byte cap')
  t.ok(rejects(underCharsOverBytes, maxBytes), 'and the intake rejects it')
})

// The property a send-side budget exists to hold: no frame we build may exceed the cap we enforce
// on receive. membership:request is the only frame carrying peer-supplied unbounded content, and
// the intake charges it BEFORE the parse — so an over-budget one is not a degraded join, it is a
// join request that never existed as far as every recipient is concerned.
test('a maximal join request is admitted by the intake that judges it', (t) => {
  const maxBytes = getPeerFrameMaxBytes()
  const hex = (n) => 'a'.repeat(n)
  const avatar = 'data:image/png;base64,' + 'A'.repeat(joinRequestAvatarMaxBytes() - 'data:image/png;base64,'.length)
  const frame = JSON.stringify({
    type: 'membership:request',
    profileKey: hex(64),
    displayName: 'ä'.repeat(NAME_MAX),
    avatar,
    topicRef: hex(64),
    inviteId: hex(64),
    sig: hex(128),
    signerKey: hex(64),
    signerNs: hex(64),
  })

  t.absent(rejects(frame, maxBytes), 'the largest join request the send path can build survives the intake')
  t.ok(validFrameShape(JSON.parse(frame)), 'and is still a well-shaped frame once parsed')
})

// Should a future field break the property above, the failure must be diagnosable from the machine
// that caused it. The receiver's warn line is on the wrong machine, and it names no frame type.
test('an oversize frame is reported by its sender, at error level', (t) => {
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const transfer = path.join(here, '..', '..', 'src', 'shared', 'network')
  const src = fs.readFileSync(path.join(transfer, 'identity-frames.js'), 'utf8')
  const senderAt = src.indexOf('export function sendFrame(')
  t.ok(senderAt >= 0, 'found sendFrame — a marker that stops matching makes the rest vacuous')
  const senderEnd = src.indexOf('async function sendIdentityFrame(', senderAt)
  t.ok(senderEnd >= 0, 'found the end marker')
  const sender = src.slice(senderAt, senderEnd)

  t.ok(/getPeerFrameMaxBytes\(\)/.test(sender), 'the send path measures against the same cap the intake enforces')
  t.ok(/log\.error\(/.test(sender), 'and says so at error level, not warn')
  t.ok(/frame\.type/.test(sender), 'naming the frame type that overflowed')

  // Each frame is checked in whichever module builds it: the membership frames are addressed, so
  // they live apart from the identity frames that announce us, and the property is per-builder.
  const builders = {
    'type: PEER_FRAME.MEMBERSHIP_REQUEST': 'identity-frames.js',
    'type: PEER_FRAME.HANDSHAKE': 'identity-frames.js',
    'type: PEER_FRAME.MEMBERSHIP_GRANT': 'membership-frames.js',
  }
  for (const [frameType, file] of Object.entries(builders)) {
    const text = file === 'identity-frames.js' ? src : fs.readFileSync(path.join(transfer, file), 'utf8')
    const at = text.indexOf(frameType)
    t.ok(at >= 0, frameType + ' is built in ' + file)
    t.ok(text.lastIndexOf('sendFrame(', at) > text.lastIndexOf('.send(JSON.stringify(', at),
      frameType + ' goes out through the measured send path')
  }
})

test('every frame type is metered, not just the two identity types', async (t) => {
  const here = path.dirname(url.fileURLToPath(import.meta.url))
  const src = fs.readFileSync(path.join(here, '..', '..', 'src', 'shared', 'network', 'frame-intake.js'), 'utf8')
  const from = src.indexOf('export function receiveFrame(')
  t.ok(from >= 0, 'found receiveFrame — a marker that stops matching makes this ordering vacuous')
  const intake = src.slice(from, src.indexOf('dispatchFrame(conn, msg)', from))

  const sizeAt = intake.indexOf('getPeerFrameMaxBytes()')
  const limitAt = intake.indexOf('frameLimiter.take(')
  const parseAt = intake.indexOf('JSON.parse(str)')
  const shapeAt = intake.indexOf('validFrameShape(msg)')
  const identityAt = intake.indexOf('IDENTITY_ASSERTING.includes(msg.type)')

  t.ok(sizeAt >= 0 && limitAt >= 0 && shapeAt >= 0, 'the cap, the general lane and the shape guard are all present')
  t.ok(identityAt >= 0, 'and the identity gate is found — a marker that stops matching makes this ordering vacuous')
  t.ok(sizeAt < parseAt, 'the size cap is charged before the decode')
  t.ok(limitAt < parseAt, 'the general lane is charged before the decode')
  t.ok(parseAt < shapeAt, 'the shape guard runs on the decoded value')
  t.ok(shapeAt < identityAt, 'and BEFORE the first property read — the ordering the bug was')
})

test('a flood trips the ban surface the identity lanes already use', (t) => {
  let now = 0
  const limiter = createRateLimiter({ burst: 256, refillMs: 20, abuseThreshold: 512, now: () => now })
  const peer = 'd'.repeat(64)
  let banned = false
  for (let i = 0; i < 5000 && !banned; i++) banned = limiter.take(peer).ban
  t.ok(banned, 'share-prepare-progress at line rate self-evicts')
})
