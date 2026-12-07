import test from 'brittle'
import { readFileSync, readdirSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(here, '../../src/shared')

// Hearing that a member shared a folder is not part of deciding who the members are. The
// membership code names the members it follows and nothing more, so a space that decides its
// members another way keeps the same folder discovery.
//
// Read as text, per this folder's rule: a guard scans src/** and imports nothing from it.
const imports = (file) => [...readFileSync(file, 'utf8').matchAll(/^import[^']*'([^']+)'/gm)].map((m) => m[1])

test('the membership fold, view and registry import nothing from shares/', (t) => {
  const files = [
    path.join(SRC, 'spaces/member-view.js'),
    path.join(SRC, 'spaces/member-registry.js'),
    ...readdirSync(path.join(SRC, 'spaces/membership')).map((f) => path.join(SRC, 'spaces/membership', f)),
  ]
  const offenders = files.flatMap((file) => imports(file).filter((spec) => /\/shares\//.test(spec)).map((spec) => `${path.basename(file)} → ${spec}`))
  t.alike(offenders, [])
})

test('share discovery reaches membership only to open a member\'s profile', (t) => {
  const specs = imports(path.join(SRC, 'shares/share-discovery.js')).filter((spec) => /\/spaces\//.test(spec))
  t.alike(specs, ['../spaces/profile.js'])
})
