// Brings peers back after this computer slept. They closed their end long ago and stopped dialling,
// hyperswarm never re-dials a peer it had accepted, and a topic lookup skips any peer whose dead
// socket still counts as connected. So: find the sockets that no longer answer, drop them, and look
// up the people who were on them.
//
// The DHT's wake signal is a guess, a gap in its own tick, so a worker that stalled or a clock that
// jumped raises it too. A socket that answers is therefore never touched, and when every socket
// answers nothing was lost and nothing is looked up.
import { createLogger } from '../core/logger.js'
import { connectedPeers, spaceDiscoveries } from './swarm-registries.js'
import { contentConnections, contentSocketsFor, refreshContentDiscovery } from './content-swarm.js'

const log = createLogger('wake-recovery')

// Packets that were queued before the sleep arrive first; an answer counts only after them.
const SETTLE_MS = 300
const PROBES = 3
const PROBE_GAP_MS = 400
const START_JITTER_MS = 250
// Lookups after the first for people still missing: a dial that failed, or a network still settling.
const REPEAT_GAPS_MS = [3000, 8000, 15000]
const OFFLINE_GAP_MS = 3000
const OFFLINE_LIMIT_MS = 120_000
const LOOKUP_BATCH = 8
// The other spaces are not urgent, and an office wakes at the same hour.
const OTHER_SPACES_JITTER_MS = 5000
const OTHER_SPACES_MIN_GAP_MS = 60_000

let getSwarm = () => null
let timers = null
let random = Math.random
let now = Date.now
// Bumped by every wake and by a stop: a run that finds another number here is over.
let generation = 0
let otherSpacesAt = -Infinity
// Who a lost socket took away: person key → { spaces, content, sockets }. Kept when a new wake
// replaces a run, so a computer that wakes and sleeps again still looks for them.
const missing = new Map()

export function initWakeRecovery(deps) {
  getSwarm = deps.getSwarm
  random = deps.random ?? Math.random
  now = deps.now ?? Date.now
}

export function startWakeRecovery(owner) {
  timers = owner
}

export function resetWakeRecovery() {
  generation++
  getSwarm = () => null
  timers = null
  otherSpacesAt = -Infinity
  missing.clear()
}

export function recoverFromWake() {
  const run = ++generation
  if (!isCurrent(run)) return
  recover(run).catch((err) => log.warn('wake recovery failed:', err.message))
}

function isCurrent(run) {
  return run === generation && !!timers && !timers.closed
}

// A stop closes the timers, so a pause in flight never returns and its run ends there.
function pause(ms) {
  return new Promise((resolve) => timers.setTimeout(resolve, ms))
}

async function recover(run) {
  const sockets = [...(getSwarm()?.connections ?? []), ...contentConnections()]
  const people = peopleOnline()
  const lost = await lostSockets(sockets, run)
  if (!isCurrent(run)) return
  if (sockets.length > 0 && lost.size === 0 && missing.size === 0) {
    log.info('wake: all', sockets.length, 'connections still answer')
    return
  }
  for (const [personKey, person] of people) {
    if (person.sockets.some((socket) => lost.has(socket))) missing.set(personKey, person)
  }
  for (const socket of lost) socket.destroy()
  log.info('wake: lost', lost.size, 'of', sockets.length, 'connections, looking for', missing.size, 'people')

  const wokeAt = now()
  const lookedUp = new Set()
  await findMissing(run, wokeAt, lookedUp)
  await lookUpOtherSpaces(run, wokeAt, lookedUp)
}

function peopleOnline() {
  return new Map([...connectedPeers].map(([personKey, peer]) => {
    const content = contentSocketsFor(personKey)
    return [personKey, { spaces: [...peer.spaces], content: content.length > 0, sockets: [peer.socket, ...content] }]
  }))
}

// The sockets that stay silent, and those that close meanwhile: a peer that hangs up or re-dials
// now had given us up, so others may have too. A keep-alive is a reliable write, so a live peer
// acknowledges it whatever else it is doing.
async function lostSockets(sockets, run) {
  await pause(SETTLE_MS)
  const before = new Map(sockets.map((socket) => [socket, packetsFrom(socket)]))
  for (let i = 0; i < PROBES && isCurrent(run); i++) {
    for (const socket of sockets) if (!socket.destroying) socket.sendKeepAlive()
    await pause(PROBE_GAP_MS)
  }
  return new Set(sockets.filter((socket) => socket.destroying || packetsFrom(socket) === before.get(socket)))
}

function packetsFrom(socket) {
  return socket.rawStream.packetsReceived
}

function isBack(personKey, { content }) {
  const socket = connectedPeers.get(personKey)?.socket
  if (!socket || socket.destroying) return false
  return !content || contentSocketsFor(personKey).some((s) => !s.destroying)
}

// One space per missing person: whoever is found there comes back in every space we share.
function spacesOfMissing() {
  const chosen = new Set()
  for (const [personKey, was] of missing) {
    if (isBack(personKey, was)) { missing.delete(personKey); continue }
    if (was.spaces.some((id) => chosen.has(id))) continue
    const spaceId = was.spaces.find((id) => spaceDiscoveries.has(id))
    if (spaceId) chosen.add(spaceId)
  }
  return [...chosen]
}

async function findMissing(run, wokeAt, lookedUp) {
  let repeats = 0
  await pause(random() * START_JITTER_MS)
  while (isCurrent(run)) {
    const spaces = spacesOfMissing()
    if (spaces.length === 0) return
    const done = await lookUp(spaces, run)
    if (!isCurrent(run)) return
    for (const spaceId of spaces.slice(0, done)) lookedUp.add(spaceId)
    const online = done === spaces.length
    const gap = online ? REPEAT_GAPS_MS[repeats++] : OFFLINE_GAP_MS
    if (gap === undefined || (!online && now() - wokeAt > OFFLINE_LIMIT_MS)) break
    await pause(gap * (1 + random() / 4))
  }
  if (isCurrent(run)) missing.clear()
}

// Whoever came online while we slept could not reach us and has stopped trying, in any space.
async function lookUpOtherSpaces(run, wokeAt, lookedUp) {
  if (!isCurrent(run) || now() - otherSpacesAt < OTHER_SPACES_MIN_GAP_MS) return
  await pause(random() * OTHER_SPACES_JITTER_MS)
  let rest = [...spaceDiscoveries.keys()].filter((spaceId) => !lookedUp.has(spaceId))
  while (isCurrent(run)) {
    rest = rest.slice(await lookUp(rest, run))
    if (!isCurrent(run)) return
    if (rest.length === 0) { otherSpacesAt = now(); return }
    if (now() - wokeAt > OFFLINE_LIMIT_MS) return
    await pause(OFFLINE_GAP_MS)
  }
}

// Returns how many spaces were looked up. It stops at the first batch the DHT answers nothing to:
// the network is not back, and the rest would be lost the same way.
async function lookUp(spaceIds, run) {
  let done = 0
  while (done < spaceIds.length && isCurrent(run)) {
    const batch = spaceIds.slice(done, done + LOOKUP_BATCH)
    const before = answersReceived()
    await Promise.all(batch.flatMap((spaceId) => [refreshControl(spaceId), refreshContentDiscovery(spaceId)]))
    if (answersReceived() === before) break
    done += batch.length
  }
  return done
}

function answersReceived() {
  return getSwarm()?.dht.stats.requests.responses ?? 0
}

async function refreshControl(spaceId) {
  try {
    await spaceDiscoveries.get(spaceId)?.refresh({ client: true, server: true })
  } catch (err) {
    log.debug('lookup failed for', spaceId, err.message)
  }
}
