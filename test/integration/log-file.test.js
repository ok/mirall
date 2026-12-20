import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { openLogFile, logLine, needsRotation, readLogTail, teeConsole } from '../../src/shared/core/log-file.js'
import { tmpDir } from '../helpers/bare-tmp.js'

test('a line carries its time, its level and every argument', (t) => {
  const err = new Error('boom')
  const text = logLine('warn', ['[net]', 'down', { peers: 2 }, err], new Date('2026-12-16T10:00:00Z'))
  t.ok(text.startsWith('2026-12-16T10:00:00.000Z warn [net] down {"peers":2} Error: boom'))
  t.ok(text.endsWith('\n'))
})

test('REGRESSION (FIX-1: every backend.log line of a headless start carried its time twice): the logger\'s own time is dropped', (t) => {
  const now = new Date('2026-12-16T10:00:00Z')
  t.is(logLine('warn', ['2026-12-16T09:59:59.998Z [worklet]', 'shutdown'], now), '2026-12-16T10:00:00.000Z warn [worklet] shutdown\n')
  t.is(logLine('info', ['2026-12-16T09:59:59.998Z'], now), '2026-12-16T10:00:00.000Z info 2026-12-16T09:59:59.998Z\n',
    'a message that is only a time is kept')
  t.is(logLine('info', ['[x] at 2026-12-16T09:59:59.998Z'], now), '2026-12-16T10:00:00.000Z info [x] at 2026-12-16T09:59:59.998Z\n',
    'a time inside the message is kept')
})

test('the log rotates to one older file once it would pass its limit', (t) => {
  const dir = tmpDir('log-file', t)
  const log = openLogFile(dir, { max: 100 })
  for (let i = 0; i < 6; i++) log.write(`${'x'.repeat(39)}\n`)
  log.close()
  t.ok(fs.statSync(path.join(dir, 'backend.log')).size <= 100)
  t.ok(fs.statSync(path.join(dir, 'backend.log.1')).size <= 100, 'and never more than twice the limit in all')
  t.absent(fs.existsSync(path.join(dir, 'backend.log.2')))
  if (Bare.platform !== 'win32') t.is(fs.statSync(path.join(dir, 'backend.log')).mode & 0o777, 0o600, 'owner-only')
  t.absent(needsRotation(0, 500, 100), 'a single long line into an empty file is written, not rotated forever')
})

test('a log whose folder is gone stops quietly; the console is still written', (t) => {
  const log = openLogFile(path.join(tmpDir('log-file', t), 'gone', 'deeper'))
  const seen = []
  const target = { log: (...a) => seen.push(a), info: () => {}, warn: () => {}, error: () => {} }
  teeConsole(log, target)
  target.log('still', 'here')
  t.alike(seen, [['still', 'here']])
})

test('every console method also reaches the file', (t) => {
  const dir = tmpDir('log-file', t)
  const log = openLogFile(dir)
  const target = { log: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  teeConsole(log, target)
  target.log('a'); target.warn('b'); target.error('c')
  log.close()
  const levels = fs.readFileSync(path.join(dir, 'backend.log'), 'utf8').trim().split('\n').map((l) => l.split(' ').slice(1).join(' '))
  t.alike(levels, ['info a', 'warn b', 'error c'])
})

const fileLine = (iso, level, text) => `${iso} ${level} ${text}\n`

test('the newest lines are read back oldest first, a stack kept with its line', (t) => {
  const dir = tmpDir('log-file', t)
  fs.writeFileSync(path.join(dir, 'backend.log.1'), fileLine('2026-12-16T09:00:00.000Z', 'warn', 'older') + fileLine('2026-12-16T09:00:01.000Z', 'warn', 'old'))
  fs.writeFileSync(path.join(dir, 'backend.log'), fileLine('2026-12-16T10:00:00.000Z', 'error', 'Error: boom') + '    at x (y.js:1)\n')

  t.alike(readLogTail(dir), [
    { at: Date.parse('2026-12-16T09:00:00.000Z'), level: 'warn', text: 'older' },
    { at: Date.parse('2026-12-16T09:00:01.000Z'), level: 'warn', text: 'old' },
    { at: Date.parse('2026-12-16T10:00:00.000Z'), level: 'error', text: 'Error: boom\n    at x (y.js:1)' },
  ])
  t.alike(readLogTail(dir, { bytes: 100 }).map((e) => e.text), ['old', 'Error: boom\n    at x (y.js:1)'], 'a line cut by the bound is left out')
  t.alike(readLogTail(tmpDir('log-file', t)), [], 'a missing log is no lines')
})
