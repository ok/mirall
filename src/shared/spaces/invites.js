// What resolveInvite answers when a connected member did not answer and nothing else held the record:
// the link may still admit by itself, so this member does not decide on it yet.
export const UNREAD_INVITE = Object.freeze({ unread: true })

// Decide what an incoming inviteId means from the resolving member's per-link record (or null).
// 'manual' on a missing record is the safe default: never auto-grant on a record we don't hold,
// never hard-refuse on its absence. `now` is injected for deterministic tests.
export function classifyInvite(rec, now = Date.now()) {
  if (rec === UNREAD_INVITE) return 'unread'
  if (!rec) return 'manual'
  if (rec.expired || (rec.expiresAt && rec.expiresAt < now)) return 'expired'
  return rec.autoApprove ? 'auto' : 'manual'
}

// Which members' locally captured snapshot may answer for a link. A member qualifies only
// when its LIVE read failed AND it has no live connection: a read that merely timed out
// against a CONNECTED peer says nothing about the record, and answering from a stale prefix
// there would auto-admit a link that peer has since revoked. A resolved live read — value or
// authoritative absence — is never second-guessed.
export function snapshotCandidates(personKeys, liveResults, isConnected) {
  const out = []
  for (let i = 0; i < personKeys.length; i++) {
    if (liveResults[i]?.resolved) continue
    if (isConnected(personKeys[i])) continue
    out.push(personKeys[i])
  }
  return out
}
