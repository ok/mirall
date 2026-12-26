import test from 'brittle'
import { readFileSync, readdirSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'

const renderer = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'renderer')
const errors = JSON.parse(readFileSync(path.join(renderer, 'locales', 'en', 'errors.json'), 'utf8'))

// useErrorText reads the errors namespace only, and i18next answers a key it does not find with the
// key itself, so a fallback from another namespace is shown to the person as it is written here.
function fallbackKeys() {
  const found = []
  for (const name of readdirSync(renderer, { recursive: true })) {
    if (!/\.tsx?$/.test(name)) continue
    const source = readFileSync(path.join(renderer, name), 'utf8')
    for (const call of source.matchAll(/\b(?:runAction|errorText)\(/g)) {
      const args = source.slice(call.index, endOfCall(source, call.index + call[0].length))
      const key = args.match(/,\s*'([^'\n]+)'\s*\)$/)
      if (key) found.push({ file: name.split(path.sep).join('/'), key: key[1] })
    }
  }
  return found
}

function endOfCall(source, from) {
  let depth = 1
  let at = from
  while (depth > 0 && at < source.length) {
    if (source[at] === '(') depth++
    if (source[at] === ')') depth--
    at++
  }
  return at
}

test('REGRESSION (a toast showed a raw text key): every fallback of a failed action is in the errors namespace', (t) => {
  const keys = fallbackKeys()
  t.ok(keys.some(({ file }) => file.endsWith('useClipboardCopy.ts')), 'the scan sees a call that names a fallback')
  t.ok(keys.some(({ file }) => file.endsWith('CommandLineCard.tsx')), 'and the command line switch')
  t.alike(keys.filter(({ key }) => !(key in errors)), [])
})
