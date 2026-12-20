// The back end's own log: what it writes to its console, also kept in backend.log in the data
// folder, so a back end no window spawned (a service, a headless start) can still be diagnosed and
// its log goes into a saved diagnostics bundle. Beside app-storage/, never inside it: hypercore-storage
// moves unknown entries out of a store directory that has no CORESTORE yet. Rotated by size to one
// older file, so it never holds more than twice the limit. Owner-only, as every file beside the store
// is. Writing is best effort: a full disk or a lost folder stops the file, never the back end.
import fs from 'bare-fs'
import path from 'bare-path'
import b4a from 'b4a'

export const BACKEND_LOG = 'backend.log'
export const MAX_LOG_BYTES = 4 * 1024 * 1024

/** @param {number} size @param {number} adding @param {number} max */
export function needsRotation(size, adding, max = MAX_LOG_BYTES) {
  return size > 0 && size + adding > max
}

/** @param {unknown} value */
function renderArg(value) {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`
  if (value === undefined) return 'undefined'
  try { return JSON.stringify(value) ?? String(value) } catch { return String(value) }
}

// The logger puts its own time before the module tag on a console it writes itself (logger.js); the
// file line already starts with one.
const LEADING_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z (?=\S)/

/** @param {string} level @param {unknown[]} args @param {Date} now */
export function logLine(level, args, now = new Date()) {
  const text = args.map(renderArg).join(' ').replace(LEADING_TIME, '')
  return `${now.toISOString()} ${level} ${text}\n`
}

/**
 * @param {string} dataDir
 * @param {{ max?: number }} [opts]
 */
export function openLogFile(dataDir, { max = MAX_LOG_BYTES } = {}) {
  const file = path.join(dataDir, BACKEND_LOG)
  let fd = -1
  let size = 0
  let broken = false

  const open = () => {
    fd = fs.openSync(file, 'a', 0o600)
    size = fs.fstatSync(fd).size
  }

  const rotate = () => {
    fs.closeSync(fd)
    fs.renameSync(file, file + '.1')
    open()
  }

  /** @param {string} line */
  const write = (line) => {
    if (broken) return
    try {
      if (fd < 0) open()
      const bytes = b4a.byteLength(line)
      if (needsRotation(size, bytes, max)) rotate()
      fs.writeSync(fd, line)
      size += bytes
    } catch {
      broken = true
    }
  }

  const close = () => {
    if (fd < 0) return
    try { fs.closeSync(fd) } catch {}
    fd = -1
  }

  return { file, write, close }
}

export const TAIL_BYTES = 256 * 1024
const FILE_LINE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) (info|warn|error) (.*)$/

/** @param {string} file @param {number} bytes */
function tailOf(file, bytes) {
  let fd = -1
  try {
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    const length = Math.min(size, bytes)
    const buf = b4a.alloc(length)
    fs.readSync(fd, buf, 0, length, size - length)
    return { text: b4a.toString(buf, 'utf-8'), whole: length === size }
  } catch {
    return { text: '', whole: true }
  } finally {
    if (fd >= 0) fs.closeSync(fd)
  }
}

/** @typedef {{ at: number, level: 'info' | 'warn' | 'error', text: string }} LogEntry */

// The newest lines of the log, oldest first, topped up from the rotated file before it. A tail cut
// inside a line drops that piece; a line without a time belongs to the entry before it (a stack).
/**
 * @param {string} dataDir
 * @param {{ bytes?: number }} [opts]
 * @returns {LogEntry[]}
 */
export function readLogTail(dataDir, { bytes = TAIL_BYTES } = {}) {
  const file = path.join(dataDir, BACKEND_LOG)
  const newest = tailOf(file, bytes)
  const older = newest.whole && newest.text.length < bytes ? tailOf(file + '.1', bytes - newest.text.length) : { text: '', whole: true }
  const lines = (older.text + newest.text).split('\n')
  if (!older.whole || (!older.text && !newest.whole)) lines.shift()
  /** @type {LogEntry[]} */
  const entries = []
  for (const raw of lines) {
    const m = FILE_LINE.exec(raw)
    if (m) entries.push({ at: Date.parse(m[1]), level: /** @type {LogEntry['level']} */ (m[2]), text: m[3] })
    else if (raw && entries.length) entries[entries.length - 1].text += '\n' + raw
  }
  return entries
}

const LEVELS = /** @type {const} */ ({ log: 'info', info: 'info', warn: 'warn', error: 'error' })

// Every console line also goes to the file, from wherever it was written: the logger's, a module's
// own console call, a crash backstop's last words.
/** @param {{ write: (line: string) => void }} sink @param {Console} [target] */
export function teeConsole(sink, target = console) {
  for (const [method, level] of Object.entries(LEVELS)) {
    const original = target[method].bind(target)
    target[method] = (...args) => {
      original(...args)
      sink.write(logLine(level, args))
    }
  }
}
