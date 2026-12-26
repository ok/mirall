import test from 'brittle'
import { readFileSync, readdirSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { Linter } from 'eslint'
import tseslint from 'typescript-eslint'
import { virtualListKeyRestrictions } from '../../eslint-rules/invariants.mjs'

const rendererDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'renderer')

function verify(linter, source, filename) {
  return linter.verify(source, {
    files: ['**/*.{js,ts,tsx}'],
    languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
    rules: { 'no-restricted-syntax': ['error', ...virtualListKeyRestrictions] },
  }, filename).filter((m) => m.ruleId === 'no-restricted-syntax')
}

// The render counts themselves are measured in a real list by the foldertree layout case, which CI
// cannot run; this holds the shape that caused them.
test('REGRESSION (FIX-TREE-ROWS): no virtual list builds its key function inline, so a render never re-measures every row', (t) => {
  const linter = new Linter()
  const caught = [
    'useVirtualizer({ count, getItemKey: (index) => keyOf(index) })',
    'useVirtualizer({ count, getItemKey: function (index) { return index } })',
    'useVirtualizer({ count, getItemKey(index) { return index } })',
    'useVirtualizer<A, B>({ count, getItemKey: (index) => index })',
  ]
  for (const source of caught) t.is(verify(linter, source, 'control.ts').length, 1, `caught: ${source}`)
  t.alike(verify(linter, 'const getItemKey = useCallback((i) => keys[i], [keys]); useVirtualizer({ count, getItemKey })', 'ok.ts'), [], 'a memoized one is the supported shape')

  let lists = 0
  for (const name of readdirSync(rendererDir, { recursive: true }).filter((f) => /\.(js|ts|tsx)$/.test(f))) {
    const source = readFileSync(path.join(rendererDir, name), 'utf8')
    if (!source.includes('useVirtualizer(')) continue
    lists += 1
    t.alike(verify(linter, source, name).map((m) => `${m.line}: ${m.message}`), [], name.split(path.sep).join('/'))
  }
  t.ok(lists > 0, 'found a virtual list to hold')
})
