import test from 'brittle'
import { recordJoinRequest, getConvergingMember, listJoinRequests, clearJoinRequest, heardJoining } from '../../src/shared/spaces/join-requests.js'

// A driveKey-bearing record is a materialized member converging (captured from a handshake), not
// an approvable join request: its driveKey is retained so a co-member can admit it once the
// approval record converges, but it must NOT be listed as a request (else a co-member could
// "approve" a peer who already joined). A genuine no-driveKey joiner is still listed.
test('a drive-holder is captured for convergence but not listed as an approvable request', (t) => {
  const sid = 'unit-jr-space'
  const jk = 'b'.repeat(64)
  const dk = 'c'.repeat(64)
  const jk2 = 'd'.repeat(64)

  recordJoinRequest(sid, jk, 'Bob', null, dk)
  t.is(getConvergingMember(sid, jk)?.driveKey, dk, 'driveKey captured for convergence')
  t.is(getConvergingMember(sid, jk)?.displayName, 'Bob', 'and the name that arrived with it — the deferred-admission replay sends this')
  t.absent(listJoinRequests(sid).some((r) => r.publicKey === jk), 'a drive-holder is NOT listed as a request')

  recordJoinRequest(sid, jk2, 'Carol', null, null)
  t.ok(listJoinRequests(sid).some((r) => r.publicKey === jk2), 'a genuine no-driveKey joiner IS listed')

  recordJoinRequest(sid, jk, 'Bob', null, null)
  t.is(getConvergingMember(sid, jk)?.driveKey, dk, 'driveKey preserved across a re-record without one')

  t.ok(clearJoinRequest(sid, jk), 'clear returns true when a request existed')
  t.absent(clearJoinRequest(sid, jk), 'clear returns false when none existed')
  t.is(getConvergingMember(sid, jk), null, 'driveKey gone after clear')
})

test('a request keeps the joining it was heard with, and a new joining is a changed request', (t) => {
  const sid = 'unit-jr-joining'
  const jk = 'e'.repeat(64)
  const j1 = '1'.repeat(64)
  const j2 = '2'.repeat(64)

  t.is(heardJoining(sid, jk), null, 'nothing heard yet')
  t.ok(recordJoinRequest(sid, jk, 'Eve', null, null, j1), 'the first request is new')
  t.is(heardJoining(sid, jk), j1)
  t.absent(recordJoinRequest(sid, jk, 'Eve', null, null, j1), 'the same request again changes nothing')

  recordJoinRequest(sid, jk, 'Eve')
  t.is(heardJoining(sid, jk), j1, 'a record made without a request frame keeps the joining')

  t.ok(recordJoinRequest(sid, jk, 'Eve', null, null, j2), 'a request for another joining is a changed request')
  t.is(heardJoining(sid, jk), j2)
  t.ok(recordJoinRequest(sid, jk, 'Eve', null, null, null), 'and so is one from a build that names none')
  t.is(heardJoining(sid, jk), null)
  clearJoinRequest(sid, jk)
})
