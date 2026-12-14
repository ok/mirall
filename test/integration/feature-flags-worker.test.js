import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { tmpDir } from '../helpers/bare-tmp.js'
import { REPO } from '../helpers/bare-repo.js'
import { loadFeatureFlags } from '../../src/shared/core/feature-flags.js'
import { flagsToRuntimeConfig } from '../../src/shared/core/runtime-config-sources.js'

function root(t, body) {
  const dir = tmpDir('flags', t)
  if (body !== undefined) fs.writeFileSync(path.join(dir, 'feature-flags.json'), body)
  return dir
}

function quiet() {
  const warnings = []
  return { warnings, log: { warn: (...args) => warnings.push(args.join(' ')) } }
}

test('the shipped file is read from the package root', (t) => {
  const { warnings, log } = quiet()
  t.alike(loadFeatureFlags(root(t, JSON.stringify({ keyFilesInStore: true, other: false })), { log }),
    { keyFilesInStore: true, other: false })
  t.alike(warnings, [])
})

test('a missing or malformed file reverts to defaults, and says so', (t) => {
  const missing = quiet()
  const none = loadFeatureFlags(root(t), { log: missing.log })
  t.alike(none, {})
  t.is(missing.warnings.length, 1, 'a missing file is warned about')
  t.alike(flagsToRuntimeConfig(none), { keyFilesInStore: false },
    'an install without the file keeps its key files beside the store')
  const broken = quiet()
  t.alike(loadFeatureFlags(root(t, '{not json'), { log: broken.log }), {})
  t.is(broken.warnings.length, 1)
  const notObject = quiet()
  t.alike(loadFeatureFlags(root(t, '[true]'), { log: notObject.log }), {})
  t.is(notObject.warnings.length, 1)
})

test('a host override merges over the file', (t) => {
  const { log } = quiet()
  const dir = root(t, JSON.stringify({ keyFilesInStore: false, other: true }))
  t.alike(loadFeatureFlags(dir, { override: { keyFilesInStore: true }, log }), { keyFilesInStore: true, other: true })
  t.alike(loadFeatureFlags(dir, { override: 'nope', log }), { keyFilesInStore: false, other: true }, 'a non-object override is ignored')
})

test('the repo root is a package root the worker can read', (t) => {
  const flags = loadFeatureFlags(REPO, { log: quiet().log })
  t.ok('keyFilesInStore' in flags, 'the shipped flag is declared')
})

// What a release ships, read the way the worker reads it. Changing a shipped flag is a deliberate
// change to this expectation.
test('the shipped flags put a new store\'s key files inside it', (t) => {
  const shipped = flagsToRuntimeConfig(loadFeatureFlags(REPO, { log: quiet().log }))
  t.is(shipped.keyFilesInStore, true)
})
