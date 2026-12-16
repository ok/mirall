import test from 'brittle'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const { readBackendLogTail } = require('../../src/main/backend-log.js')

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'backend-log-'))
const line = (iso, level, text) => `${iso} ${level} ${text}\n`

test('the back end\'s lines come back as bundle entries, a stack kept with its line', (t) => {
  const d = dir()
  fs.writeFileSync(path.join(d, 'backend.log'),
    line('2026-12-16T10:00:00.000Z', 'info', '[worklet] listening') +
    line('2026-12-16T10:00:01.000Z', 'error', 'Error: boom') + '    at x (y.js:1)\n')
  const entries = readBackendLogTail(d)
  t.alike(entries.map((e) => [e.source, e.level, e.text]), [
    ['backend', 'info', '[worklet] listening'],
    ['backend', 'error', 'Error: boom\n    at x (y.js:1)'],
  ])
  t.is(entries[0].at, Date.parse('2026-12-16T10:00:00.000Z'))
})

test('the tail is bounded, starts on a whole line, and is topped up from the rotated file', (t) => {
  const d = dir()
  fs.writeFileSync(path.join(d, 'backend.log.1'), line('2026-12-16T09:00:00.000Z', 'warn', 'older') + line('2026-12-16T09:00:01.000Z', 'warn', 'old'))
  fs.writeFileSync(path.join(d, 'backend.log'), line('2026-12-16T10:00:00.000Z', 'warn', 'new'))
  t.alike(readBackendLogTail(d).map((e) => e.text), ['older', 'old', 'new'], 'both files, oldest first')
  const cut = readBackendLogTail(d, { bytes: 70 }).map((e) => e.text)
  t.alike(cut, ['old', 'new'], 'a line cut by the bound is left out')
})

test('every line is redacted, and a missing log is no lines', (t) => {
  const d = dir()
  fs.writeFileSync(path.join(d, 'backend.log'), line('2026-12-16T10:00:00.000Z', 'info', 'path /Users/ana/x'))
  t.alike(readBackendLogTail(d, { redactLine: (s) => s.replace('/Users/ana', '~') }).map((e) => e.text), ['path ~/x'])
  t.alike(readBackendLogTail(dir()), [])
})
