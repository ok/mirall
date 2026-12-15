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
  t.alike(loadFeatureFlags(root(t, JSON.stringify({ exampleFlag: true, other: false })), { log }),
    { exampleFlag: true, other: false })
  t.alike(warnings, [])
})

test('a missing or malformed file reverts to defaults, and says so', (t) => {
  const missing = quiet()
  const none = loadFeatureFlags(root(t), { log: missing.log })
  t.alike(none, {})
  t.is(missing.warnings.length, 1, 'a missing file is warned about')
  t.alike(flagsToRuntimeConfig(none), {}, 'an install without the file runs on defaults')
  const broken = quiet()
  t.alike(loadFeatureFlags(root(t, '{not json'), { log: broken.log }), {})
  t.is(broken.warnings.length, 1)
  const notObject = quiet()
  t.alike(loadFeatureFlags(root(t, '[true]'), { log: notObject.log }), {})
  t.is(notObject.warnings.length, 1)
})

test('a host override merges over the file', (t) => {
  const { log } = quiet()
  const dir = root(t, JSON.stringify({ exampleFlag: false, other: true }))
  t.alike(loadFeatureFlags(dir, { override: { exampleFlag: true }, log }), { exampleFlag: true, other: true })
  t.alike(loadFeatureFlags(dir, { override: 'nope', log }), { exampleFlag: false, other: true }, 'a non-object override is ignored')
})

test('the repo root is a package root the worker can read', (t) => {
  const { warnings, log } = quiet()
  t.alike(loadFeatureFlags(REPO, { log }), {}, 'the shipped file declares no flag')
  t.alike(warnings, [], 'and reads without a warning')
})
