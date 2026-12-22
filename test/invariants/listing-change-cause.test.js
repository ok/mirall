import test from 'brittle'
import { readFileSync, readdirSync, statSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { parseSource, forEachNode, staticString, calleeName } from '../helpers/ast-scan.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(here, '../../src')

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (p.endsWith('.js')) out.push(p)
  }
  return out
}

// The sites whose change no record names: a reader following the listing reads it again. A loose
// list is not followed, so its sites say nothing either.
const WHOLE_LISTING = {
  'shared/folders/foreign-verbs.js': 2,
  'shared/folders/mirror-pass.js': 1,
  'shared/folders/mirror-watcher.js': 1,
  'shared/folders/owned-folders.js': 1,
  'shared/network/source-availability.js': 2,
  'shared/transfer/overlay/loose-publish.js': 1,
  'worker/ipc/files.js': 3,
  'worker/ipc/owned-folders.js': 1,
}

// The list names its files with forward slashes on every platform.
const rel = (file) => path.relative(SRC, file).split(path.sep).join('/')

// A listing a reader follows is brought up to date from the catalog and from this device's
// transfers. A change event either says which of the two records it (`cause`), or it stops every
// reader following that listing and they read it again. A new emit site has to choose, here.
test('every share-files-updated site says where its change is recorded, or is listed as changing the whole listing', (t) => {
  const bare = {}
  const causes = new Set()
  for (const file of walk(SRC)) {
    const { ast, visitorKeys } = parseSource(readFileSync(file, 'utf8'), file)
    forEachNode(ast, visitorKeys, (node) => {
      if (node.type !== 'CallExpression') return
      const callee = calleeName(node.callee)
      if (callee !== 'emit' && callee !== 'emitMirrorEvent') return
      if (staticString(node.arguments[0]) !== 'event:share-files-updated') return
      const payload = node.arguments[1]
      const cause = payload?.type === 'ObjectExpression' ? payload.properties.find((p) => p.type === 'Property' && p.key.name === 'cause') : null
      if (cause) causes.add(staticString(cause.value))
      else bare[rel(file)] = (bare[rel(file)] ?? 0) + 1
    })
  }
  t.alike(bare, WHOLE_LISTING)
  t.alike([...causes].sort(), ['catalog', 'transfer'])
})
