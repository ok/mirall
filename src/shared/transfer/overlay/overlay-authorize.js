// THE SERVE GATE decision, as a pure factory over its collaborators — NO bare/
// swarm imports, so the truth table unit-tests under brittle-node with fakes.
// overlay-instance.js wires in the real helpers: socket identity auth
// (socketAuthorized — control or content plane), membership (isApprovedMember),
// and the per-requester rate limiter.
//
// Deny is surfaced to the protocol as a silent drop — observationally
// identical to "I don't hold it", so a non-member learns nothing (no oracle).

// Denial reasons. Only UNAUTHENTICATED and NOT_A_MEMBER mean "access refused"; the other three are
// ordinary operation — NO_SOCKET is a teardown race, RATE_LIMITED is flow control for a peer that
// asks for files faster than the budget allows and has filled its waiting room, and NOT_HELD
// is simply a request for content this device does not advertise. Conflating them makes a busy
// mirror look like a stream of security incidents.
/** @internal */
export const DENY = {
  NO_SOCKET: 'no-socket',
  UNAUTHENTICATED: 'unauthenticated',
  RATE_LIMITED: 'rate-limited',
  NOT_A_MEMBER: 'not-a-member',
  NOT_HELD: 'not-held',
}

export const SECURITY_DENIALS = new Set([DENY.UNAUTHENTICATED, DENY.NOT_A_MEMBER])

/**
 * @param {object} deps
 * @param {{ get(peer): any }} deps.peerSocket overlay peer → swarm socket
 * @param {(socket, fromHex) => boolean} deps.socketAuthorized is this profile key Noise-authenticated on this socket?
 * @param {(spaceId, fromHex) => Promise<boolean>} deps.isApprovedMember approved-membership check for a space
 * @param {{ take(key): { ok: boolean } | Promise<{ ok: boolean }> }} deps.serveLimiter per-requester serve budget
 * @param {{ spacesFor(hash): Iterable<string> }} deps.serveIndex
 * @returns {(peer, from, contentHash, opts?: { rateLimit?: boolean }) => Promise<boolean>}
 */
export function makeServeAuthorizer({ peerSocket, socketAuthorized, isApprovedMember, serveLimiter, serveIndex, onDeny = null }) {
  return async function authorizeServe(peer, from, contentHash, { rateLimit = true } = {}) {
    const deny = (reason) => {
      if (onDeny) { try { onDeny(reason, { peer, from, contentHash }) } catch { /* never break the gate */ } }
      return false
    }
    const socket = peerSocket.get(peer)
    if (!socket) return deny(DENY.NO_SOCKET)                           // peer not attached on a live socket
    // 1) socket auth: the claimed profileKey must be Noise-authenticated on THIS socket.
    if (!from || !socketAuthorized(socket, from)) return deny(DENY.UNAUTHENTICATED)
    // 2) rate limit: per-requester serve budget, keyed on the asker identity. A request past the
    //    burst waits its turn here; only one past the waiting room is refused. Skipped when we
    //    re-validate a grant WE already issued (an epoch bump, not an inbound request) — charging
    //    that to the asker's budget would revoke healthy transfers for being numerous.
    if (rateLimit && !(await serveLimiter.take(from)).ok) return deny(DENY.RATE_LIMITED)
    // 3) membership: the asker must be an approved member of a space advertising this hash.
    //    A hash NO space advertises is not a refusal of anyone — we hold nothing to refuse. A
    //    requester may ask any peer it is connected to, so being asked for content we do not hold
    //    is routine; NOT_A_MEMBER there would file one security row per file of an ordinary mirror.
    let advertised = false
    for (const spaceId of serveIndex.spacesFor(contentHash)) {
      advertised = true
      if (await isApprovedMember(spaceId, from)) return true
    }
    return deny(advertised ? DENY.NOT_A_MEMBER : DENY.NOT_HELD)
  }
}

// THE FETCH GATE. A content request goes only to a peer whose socket carries the file owner's
// authenticated identity. Only the owner advertises a hash for serving, so no other peer can answer;
// a socket that merely shares the content topic never learns what we fetch and never supplies the
// chunk map.
export function makeHolderAuthorizer({ peerSocket, socketAuthorized }) {
  return function authorizeHolder(peer, ownerKey) {
    const socket = peerSocket.get(peer)
    return !!socket && !!ownerKey && socketAuthorized(socket, ownerKey)
  }
}
