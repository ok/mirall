import test from 'brittle'
import { readFileSync, readdirSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(here, '../..')

// Who is in a space is asked of src/shared/spaces/membership/read.js, with the space record. A
// caller that reads the stored roster itself knows how one membership model keeps its members, and
// a space that keeps them another way would then need a change in every such caller.
//
// The renderer is out of scope: it reads the projected Space the worker ships, not a space record.
// Read as text, per this folder's rule: a guard scans src/** and imports nothing from it.
function sources(dir = path.join(ROOT, 'src')) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) { if (entry.name !== 'renderer') out.push(...sources(full)) }
    else if (/\.(js|ts)$/.test(entry.name)) out.push(full)
  }
  return out
}

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/')
const code = (file) => readFileSync(file, 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n')
const matching = (pattern) => sources().filter((file) => pattern.test(code(file))).map(rel).sort()

test('only the read interface and the space store touch a space record\'s roster', (t) => {
  t.alike(matching(/\bspace\??\.members\b/), [
    'src/shared/spaces/membership/read.js',
    'src/shared/spaces/space.js',
  ])
})

test('the standing rules are reached through the read interface', (t) => {
  t.alike(matching(/from '[^']*\/member-standing\.js'/), [
    'src/shared/spaces/member-fanout.js',
    'src/shared/spaces/membership/read.js',
  ])
})
