// Another installation running this identity signs a second history of its replicated bees, which
// every peer that sees both refuses for good. Once one is seen, or a split is found, this
// installation stops writing them until the user says it is the one to keep. The stop is kept beside
// the store, next to the restore hold, so a restart keeps it; it lifts only while no other
// installation is connected. bare-fs and bare-path load lazily, so the store stays loadable under
// plain Node.
import b4a from 'b4a'
import { writeFileAtomic } from './atomic-file.js'
import { AppError } from './errors.js'
import { CODES } from '../contract/errors.js'
import { TWIN_REASON, TWIN_REASONS } from '../contract/twin-reason.js'
import { createLogger } from './logger.js'

/** @import { TwinStatus } from '../contract/responses.js' */

export const TWIN_STOP_FILE = 'identity-twin.json'

const log = createLogger('twin-stop')

let file = null
let stop = null
const twinSockets = new Set()
let onChange = () => {}

async function io() {
  return { fs: (await import('bare-fs')).default, path: (await import('bare-path')).default }
}

function parseStop(bytes) {
  try {
    const parsed = JSON.parse(b4a.toString(bytes))
    if (parsed?.v === 1 && TWIN_REASONS.includes(parsed.reason) && typeof parsed.since === 'number') {
      return { reason: parsed.reason, since: parsed.since }
    }
  } catch {}
  return { reason: TWIN_REASON.SEEN, since: 0 }
}

// A file that cannot be read keeps the stop: reading it as "no stop" would reopen the writes it exists
// to prevent.
export async function initTwinStop({ storagePath, onChange: changed = () => {} }) {
  const { fs, path } = await io()
  file = path.join(path.dirname(storagePath), TWIN_STOP_FILE)
  onChange = changed
  stop = fs.existsSync(file) ? parseStop(fs.readFileSync(file)) : null
}

export function twinStopped() {
  return stop !== null
}

export function assertNotTwinStopped() {
  if (stop) throw new AppError(CODES.TWIN_STOPPED, 'twin: this identity is running on another computer')
}

/** @returns {TwinStatus | null} */
export function twinStatus() {
  return stop ? { ...stop, connected: twinSockets.size > 0 } : null
}

// A split outranks a sighting: it is the worse news, and the one the user has to hear.
export async function stopForTwin(reason) {
  if (stop && (stop.reason === reason || stop.reason === TWIN_REASON.SPLIT)) return false
  const next = { reason, since: stop?.since ?? Date.now() }
  stop = next
  if (file) await writeFileAtomic(file, b4a.from(JSON.stringify({ v: 1, ...next })))
  onChange()
  return true
}

// The connection is kept, its frames dropped, so the app can tell whether the other installation
// still runs.
export function meetTwin(socket) {
  if (twinSockets.has(socket)) return
  twinSockets.add(socket)
  socket.once('close', () => {
    twinSockets.delete(socket)
    onChange()
  })
  log.warn('another installation is running this identity: its changes and ours would split it, so this one stops writing')
  stopForTwin(TWIN_REASON.SEEN).then((changed) => { if (!changed) onChange() }, (err) => log.warn('twin stop not recorded:', err.message))
}

export function isTwinSocket(socket) {
  return twinSockets.has(socket)
}

export async function resumeFromTwin() {
  if (twinSockets.size > 0) throw new AppError(CODES.TWIN_CONNECTED, 'twin: the other computer is still connected')
  if (!stop) return false
  stop = null
  if (file) (await io()).fs.rmSync(file, { force: true })
  onChange()
  return true
}

export function resetTwinStop() {
  file = null
  stop = null
  twinSockets.clear()
  onChange = () => {}
}
