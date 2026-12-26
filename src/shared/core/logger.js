// Leveled console logger with a `[module]` prefix. The level is re-read from runtime
// config on every call, so flipping `verbose` takes effect immediately: verbose ⇒
// debug and up, otherwise warnings + errors only. A worker that writes its own output (started
// without a host, and not under a journal that stamps lines itself) puts an ISO time first.
import { getRuntimeConfig } from './runtime-config.js'

const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 }

// Ordered key=value appended to the message, not JSON: the transport is a console line forwarded
// to main and read by a human with grep. Tagged with a symbol rather than recognised by shape, so
// the ~440 positional call sites that already log a plain object keep printing exactly as they do
// now. Symbol.for and not Symbol(): a module loaded through two specifiers would otherwise mint
// two tags, and a bag created under one would render as an object under the other.
const FIELDS = Symbol.for('mirall.logFields')

export function fields(bag) {
  return { [FIELDS]: bag }
}

function renderValue(value) {
  if (typeof value !== 'string') return value
  return value.includes(' ') || value === '' ? JSON.stringify(value) : value
}

// An absolute path with a space is quoted: arguments are joined by spaces, and without the quotes
// nothing downstream (redaction above all) can tell where the path ends.
const ABSOLUTE_PATH = /^(?:\/[^\s/]|[A-Za-z]:[\\/]|\\\\)/

function quotePath(arg) {
  return typeof arg === 'string' && arg.includes(' ') && ABSOLUTE_PATH.test(arg) ? JSON.stringify(arg) : arg
}

function render(given) {
  const args = given.map(quotePath)
  const last = args[args.length - 1]
  if (!last || typeof last !== 'object' || !last[FIELDS]) return args
  const pairs = []
  for (const [key, value] of Object.entries(last[FIELDS])) {
    if (value === undefined || value === null) continue
    pairs.push(`${key}=${renderValue(value)}`)
  }
  const head = args.slice(0, -1)
  return pairs.length ? [...head, pairs.join(' ')] : head
}

function level() {
  const cfg = getRuntimeConfig()
  return cfg.verbose ? LOG_LEVELS.debug : LOG_LEVELS.warn
}

function tag(module) {
  return getRuntimeConfig().logTimestamps ? `${new Date().toISOString()} [${module}]` : `[${module}]`
}

/** @typedef {ReturnType<typeof createLogger>} Logger */

/** @param {string} module */
export function createLogger(module) {
  return {
    debug: (...args) => { if (level() <= 0) console.log(tag(module), ...render(args)) },
    info: (...args) => { if (level() <= 1) console.log(tag(module), ...render(args)) },
    warn: (...args) => { if (level() <= 2) console.warn(tag(module), ...render(args)) },
    error: (...args) => { if (level() <= 3) console.error(tag(module), ...render(args)) },
  }
}
