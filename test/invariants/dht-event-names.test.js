import test from 'brittle'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src')

const readAll = (dir) => readdirSync(dir, { recursive: true })
  .filter((file) => file.endsWith('.js'))
  .map((file) => readFileSync(path.join(dir, file), 'utf8'))
  .join('\n')

const librarySource = (root) => readFileSync(path.join(root, 'index.js'), 'utf8') + readAll(path.join(root, 'lib'))
const packageRoot = (name, from = require) => path.dirname(from.resolve(`${name}/package.json`))
const subscribed = (text, emitter) => new Set([...text.matchAll(new RegExp(`\\b${emitter}\\??\\.(?:on|once)\\('([^']+)'`, 'gi'))].map((m) => m[1]))
const emitted = (text) => new Set([...text.matchAll(/\bemit\('([^']+)'/g)].map((m) => m[1]))

// An event name nothing emits is a handler that never runs, and nothing else reports it.
test('REGRESSION (FIX-WAKE): every DHT event the app listens for is one the installed DHT emits', (t) => {
  const hyperdht = packageRoot('hyperdht')
  const dhtRpc = packageRoot('dht-rpc', createRequire(path.join(hyperdht, 'package.json')))
  const events = emitted(librarySource(hyperdht) + librarySource(dhtRpc))
  const names = subscribed(readAll(src), 'dht')
  t.ok(names.size > 0, 'the scan finds the subscriptions')
  for (const name of names) t.ok(events.has(name), `'${name}' is emitted`)
})

test('every Hyperswarm event the app listens for is one the installed Hyperswarm emits', (t) => {
  const events = emitted(librarySource(packageRoot('hyperswarm')))
  const names = subscribed(readAll(src), 'swarm')
  t.ok(names.size > 0, 'the scan finds the subscriptions')
  for (const name of names) t.ok(events.has(name), `'${name}' is emitted`)
})
