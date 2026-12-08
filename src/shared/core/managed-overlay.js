// The organization's locked values as the rest of the app sees them: null on every install without
// an accepted license, and then nothing anywhere behaves differently. Only ManagedConfig sets it; its
// close resets it.
import { AppError } from './errors.js'
import { CODES } from '../contract/errors.js'

let overlay = null
let orgRelayTest = null

export const getManagedOverlay = () => overlay

/** @internal ManagedConfig only */
export function setManagedOverlay(next) {
  overlay = next
}

export function resetManagedOverlay() {
  overlay = null
  orgRelayTest = null
}

export const isLocked = (key) => overlay !== null && key in overlay.settings

// The last Test of the organization's relay: kept in memory, never in the person's settings.
export const getOrgRelayTest = () => orgRelayTest
export function setOrgRelayTest(verdict) {
  orgRelayTest = verdict
}

const sameValue = (a, b) => a === b || (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && a.publicKey === b.publicKey)

const lockedError = (key, channel) => new AppError(CODES.MANAGED_LOCKED, `${channel}: ${key} is set by your organization`)

// Refuses a write that would change a value the organization has locked. Re-sending the effective
// value is allowed, so a caller that echoes the current value keeps working.
export function assertUnlocked(key, next, current, channel) {
  if (next === undefined || !isLocked(key) || sameValue(next, current)) return
  throw lockedError(key, channel)
}

// An organization that keeps recording on keeps the record: nothing may delete what it requires,
// neither a purge nor a smaller row cap. A gate locks only toward on, so locked means recording.
// One that has the activity sent to it keeps the record as well: rows not yet sent would be lost,
// and a log started again would number its rows like ones the organization already holds, which
// it drops as duplicates.
const RECORD_KEEPING_KEYS = ['audit.enabled', 'audit.forwardingEnabled']
const recordKeptBy = () => (overlay === null ? null : RECORD_KEEPING_KEYS.find((key) => overlay.settings[key] === true) ?? null)

export const recordKept = () => recordKeptBy() !== null

export function assertRecordKept(channel) {
  const key = recordKeptBy()
  if (key) throw lockedError(key, channel)
}
