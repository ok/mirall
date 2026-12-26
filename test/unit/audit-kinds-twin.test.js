import test from 'brittle'
import { existsSync, readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'

const here = path.dirname(fileURLToPath(import.meta.url))
const renderer = path.join(here, '..', '..', 'src', 'renderer')

// This test used to diff two hand-maintained lists, then guarded a re-export shim. The vocabulary
// lives once in the contract package and the one renderer consumer imports it directly — what is
// worth guarding is that nobody reintroduces a twin.
test('the renderer holds no audit-kind twin', (t) => {
  t.absent(existsSync(path.join(renderer, 'auditKinds.ts')), 'the shim is gone')
  // The kind list is read where the search term is turned into a kinds filter.
  const hook = readFileSync(path.join(renderer, 'hooks', 'useActivityFilters.ts'), 'utf8')
  t.ok(/from '\.\.\/\.\.\/shared\/contract\/audit-kinds\.js'/.test(hook), 'useActivityFilters imports the contract')
})
