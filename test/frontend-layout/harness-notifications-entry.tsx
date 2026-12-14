// Starts the REAL notification dispatcher with the OS notification captured, and asserts two rules
// of what it shows: (1) a finished download that took under a minute is announced by its bare file
// name, one that took a minute or more adds its size, how long it took and its average speed; and
// (2) join requests, the answer to one's own request, role changes and removals all follow the
// join-requests switch — with it off, none of them is shown.
import './harness-bootstrap.js'
import i18n from '../../src/renderer/platform/i18n.js'
import { startNotifications } from '../../src/renderer/notifications/dispatcher.js'
import { getNotificationPrefs, setNotificationPrefs } from '../../src/renderer/platform/config-client.js'
import { coercePrefs } from '../../src/renderer/notifications/prefs-shape.js'
import { formatSize, formatSpeed } from '../../src/renderer/format/utils.js'
import { formatDuration } from '../../src/renderer/model/connectivity.js'
import type { NotificationSpec } from '../../src/renderer/platform/global.d.js'

interface HarnessResults {
  pass: boolean
  error: string | null
  checks: Record<string, boolean>
  bodies: Record<string, string | null>
  membershipShown: { off: string[]; on: string[] }
}

declare global {
  interface Window {
    __results: HarnessResults
    __fakeEmit: (frame: Record<string, unknown>) => void
  }
}

const MINUTE = 60_000
const SIZE = 3.2e9

const shown: NotificationSpec[] = []
window.bridge.isWindowFocused = () => Promise.resolve(false)
window.bridge.notify = (spec: NotificationSpec) => {
  shown.push(spec)
  return Promise.resolve()
}
startNotifications({ getMember: () => null, getSpaceName: () => 'Dailies' })

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function setJoinRequests(on: boolean): Promise<void> {
  const prefs = coercePrefs(getNotificationPrefs())
  return setNotificationPrefs({ ...prefs, events: { ...prefs.events, joinRequests: on } })
}

// Each download finishes in a space of its own, so each is the first of its burst and is shown at once.
function completed(spaceId: string, file: string, tookMs: number | null): void {
  window.__fakeEmit({
    type: 'event:transfer-complete',
    transferId: `${spaceId}|share1|${file}`,
    spaceId,
    path: `Grade/${file}`,
    localPath: `/Users/you/Downloads/${file}`,
    size: SIZE,
    timing: tookMs === null ? null : { startedAt: 1000, endedAt: 1000 + tookMs, activeMs: tookMs, bytes: SIZE, pauses: 0, peakRate: null, curve: null },
  })
}

function timedBody(file: string, tookMs: number): string {
  return i18n.t('notifications.transferCompleteTimedBody', {
    file,
    size: formatSize(SIZE),
    took: formatDuration(tookMs),
    speed: formatSpeed(Math.round((SIZE * 1000) / tookMs)),
  })
}

function emitMembership(round: string): void {
  const spaceId = `space-${round}`
  window.__fakeEmit({ type: 'event:member-join-request', spaceId, publicKey: `joiner-${round}`, displayName: 'Bea', avatar: null })
  window.__fakeEmit({ type: 'event:membership-granted', spaceId })
  window.__fakeEmit({ type: 'event:membership-denied', spaceId })
  window.__fakeEmit({ type: 'event:member-role-changed', spaceId, publicKey: 'self', displayName: 'You', self: true, owner: true, changedBy: 'owner', changedByName: 'Olga' })
  window.__fakeEmit({ type: 'event:membership-removed', spaceId })
}

const MEMBERSHIP_PREFIXES = ['join-request:', 'membership-granted:', 'membership-denied:', 'role-changed:', 'membership-removed:']
const membershipIds = (round: string) => shown
  .map((s) => s.id)
  .filter((id) => MEMBERSHIP_PREFIXES.some((p) => id.startsWith(p)) && id.includes(`space-${round}`))

async function run(): Promise<void> {
  completed('space-a', 'quick.mov', 30_000)
  completed('space-b', 'edge.mov', MINUTE - 1)
  completed('space-c', 'minute.mov', MINUTE)
  completed('space-d', 'long.mov', 5 * MINUTE)
  completed('space-e', 'untimed.mov', null)
  await sleep(300)
  const bodyOf = (spaceId: string) => shown.find((s) => s.id.startsWith(`transfer-complete:${spaceId}:`))?.body ?? null

  await setJoinRequests(false)
  emitMembership('off')
  await sleep(300)
  const off = membershipIds('off')

  await setJoinRequests(true)
  emitMembership('on')
  await sleep(300)
  const on = membershipIds('on')

  const bodies = {
    quick: bodyOf('space-a'), edge: bodyOf('space-b'), minute: bodyOf('space-c'), long: bodyOf('space-d'), untimed: bodyOf('space-e'),
  }
  const checks = {
    'under a minute: the bare file name': bodies.quick === 'quick.mov' && bodies.edge === 'edge.mov',
    'at a minute: size, duration and speed': bodies.minute === timedBody('minute.mov', MINUTE),
    'over a minute: size, duration and speed': bodies.long === timedBody('long.mov', 5 * MINUTE),
    'no timing: the bare file name': bodies.untimed === 'untimed.mov',
    'join requests off: no request, answer, role change or removal is shown': off.length === 0,
    'join requests on: each of them is shown': MEMBERSHIP_PREFIXES.every((p) => on.some((id) => id.startsWith(p))),
  }
  window.__results = {
    pass: Object.values(checks).every(Boolean),
    error: null,
    checks,
    bodies,
    membershipShown: { off, on },
  }
}

run().catch((err: Error) => {
  window.__results = { pass: false, error: err.message, checks: {}, bodies: {}, membershipShown: { off: [], on: [] } }
})
