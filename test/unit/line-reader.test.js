import test from 'brittle'
import { createLineReader } from '../../src/renderer/ipc/line-reader.js'

const feed = (reader, chunks) => chunks.flatMap((chunk) => reader.push(chunk))

test('a line split across chunks comes out once, whole', (t) => {
  const reader = createLineReader()
  t.alike(reader.push('{"a":'), [])
  t.alike(reader.push(''), [], 'a chunk that decoded to nothing changes nothing')
  t.alike(reader.push('1'), [])
  t.alike(reader.push('}\n'), ['{"a":1}'])
  t.alike(reader.push('{"b":2}\n'), ['{"b":2}'], 'and nothing of it leaks into the next')
})

test('one chunk can end a line, carry whole ones and start another', (t) => {
  const reader = createLineReader()
  reader.push('fir')
  t.alike(reader.push('st\nsecond\nthird\nfou'), ['first', 'second', 'third'])
  t.alike(reader.push('rth\n'), ['fourth'])
})

test('a line may end at a chunk edge, or its newline may open the next chunk', (t) => {
  t.alike(feed(createLineReader(), ['one\n', 'two\n']), ['one', 'two'])
  t.alike(feed(createLineReader(), ['one', '\ntwo', '\n']), ['one', 'two'])
})

test('an empty line is handed on, not merged with its neighbours', (t) => {
  t.alike(feed(createLineReader(), ['\n']), [''])
  t.alike(feed(createLineReader(), ['one\n\ntwo\n', '\n', 'three\n']), ['one', '', 'two', '', 'three'])
})

test('reset drops the half-line and leaves the reader usable', (t) => {
  const reader = createLineReader()
  reader.push('half a li')
  reader.reset()
  t.alike(reader.push('whole\n'), ['whole'])
})

// The leftover is in place before the caller gets the lines, so a reset while it works through them
// reaches the half-line that followed them in the same chunk.
test('a reset between push and delivery drops the half-line of that chunk', (t) => {
  const reader = createLineReader()
  t.alike(reader.push('one\ntwo\nhalf'), ['one', 'two'])
  reader.reset()
  t.alike(reader.push('three\n'), ['three'])
})

test('every chunk size yields the lines a single split does', (t) => {
  const text = '{"id":1}\n\n{"name":"Müller 项目 📁"}\n' + 'x'.repeat(50) + '\n\n\ntail'
  const expected = text.split('\n').slice(0, -1)
  for (let size = 1; size <= text.length; size++) {
    const chunks = []
    for (let at = 0; at < text.length; at += size) chunks.push(text.slice(at, at + size))
    const lines = feed(createLineReader(), chunks)
    if (JSON.stringify(lines) !== JSON.stringify(expected)) t.fail(`chunks of ${size}`)
  }
  t.pass(`chunks of 1 to ${text.length}`)
})
