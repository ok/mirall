const fs = require('fs')
const path = require('path')

// The tail of the back end's own log (src/shared/core/log-file.js), for a diagnostics bundle when
// the app did not spawn the back end and so holds none of its lines in the log ring. Bounded: the
// newest bytes of backend.log, topped up from the rotated file before it, each line redacted the way
// the ring's are.
const BACKEND_LOG = 'backend.log'
const TAIL_BYTES = 256 * 1024
const LINE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) (info|warn|error) (.*)$/

function tailOf(file, bytes) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    const length = Math.min(size, bytes)
    const buf = Buffer.alloc(length)
    fs.readSync(fd, buf, 0, length, size - length)
    return { text: buf.toString('utf-8'), whole: length === size }
  } catch {
    return { text: '', whole: true }
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

function readBackendLogTail(dataDir, { redactLine = (line) => line, bytes = TAIL_BYTES } = {}) {
  const file = path.join(dataDir, BACKEND_LOG)
  const newest = tailOf(file, bytes)
  const older = newest.whole && newest.text.length < bytes ? tailOf(file + '.1', bytes - newest.text.length) : { text: '', whole: true }
  const lines = (older.text + newest.text).split('\n')
  // A tail cut mid-file starts inside a line; that first piece is dropped.
  if (!older.whole || (!older.text && !newest.whole)) lines.shift()
  const entries = []
  for (const raw of lines) {
    const m = LINE.exec(raw)
    if (m) entries.push({ at: Date.parse(m[1]), source: 'backend', level: m[2], text: redactLine(m[3]) })
    else if (raw && entries.length) entries[entries.length - 1].text += '\n' + redactLine(raw)
  }
  return entries
}

module.exports = { readBackendLogTail }
