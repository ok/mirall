import test from 'brittle'
import { readdirSync, statSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'

const COMPONENTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/renderer/components')

// A list rather than a count: adding a folder is a decision, and taking a row here is how it gets
// made deliberately instead of by whoever had nowhere else to put a file.
const FOLDERS = ['about', 'activity', 'backup', 'batch', 'cards', 'folder', 'layout', 'listing', 'managed', 'modals', 'network', 'path', 'primitives', 'share-drop', 'space', 'storage', 'tips', 'toast', 'transfers']

test('every components/ child is a named feature', (t) => {
  const actual = readdirSync(COMPONENTS)
    .filter((name) => statSync(path.join(COMPONENTS, name)).isDirectory())
    .sort()
  t.alike(actual, [...FOLDERS].sort(), 'a new component folder takes a row here')
})
