import test from 'brittle'
import { readFileSync, readdirSync, statSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { TIP_HINT } from '../../src/shared/tips/tip-hints.js'
import { TIP_NOTE } from '../../src/shared/contract/tips.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SERVICE = 'src/worker/tips-service.js'
const OWN = new Set([SERVICE, 'src/shared/tips/tip-hints.js', 'src/shared/contract/tips.js'])

function walk(dir, out = []) {
  for (const name of readdirSync(path.join(root, dir))) {
    const rel = path.join(dir, name)
    if (statSync(path.join(root, rel)).isDirectory()) { if (name !== 'locales') walk(rel, out) }
    else if (/\.(js|ts|tsx)$/.test(name) && !OWN.has(rel)) out.push(rel)
  }
  return out
}

const senders = walk('src').map((f) => readFileSync(path.join(root, f), 'utf8')).join('\n')
const service = readFileSync(path.join(root, SERVICE), 'utf8')

test('every tip hint is sent by the data layer and taken by the tips service', (t) => {
  for (const key of Object.keys(TIP_HINT)) {
    t.ok(senders.includes(`TIP_HINT.${key}`), `${key} is sent`)
    t.ok(service.includes(`TIP_HINT.${key}`), `${key} is taken`)
  }
})

test('every window note is sent by the renderer and taken by the tips service', (t) => {
  for (const key of Object.keys(TIP_NOTE)) {
    t.ok(senders.includes(`TIP_NOTE.${key}`), `${key} is sent`)
    t.ok(service.includes(`TIP_NOTE.${key}`), `${key} is taken`)
  }
})
