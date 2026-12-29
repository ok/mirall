import test from 'brittle'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'

// The start screen is drawn by assets/index.html before any script runs, so it cannot use Logo.tsx
// and carries a copy of the lettering. These hold the copy, and the slots the app fills, together.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')
const html = read('assets/index.html')
const logo = read('src/renderer/components/primitives/Logo.tsx')
const bootScreen = read('src/renderer/screens/BootScreen.tsx')
const css = read('src/renderer/styles/tailwind.css')

// Every shape of the wordmark's group as its attributes, less the group the start screen moves its dot by.
function shapes(source, dot) {
  const group = source.match(/<g transform="matrix\(4\.166667[\s\S]*?<\/g>/)?.[0] ?? ''
  return [...group.replace('<g class="boot-dot">', '').matchAll(/<(g|path|rect)\s([\s\S]*?)\/?>/g)].map(([, tag, attrs]) => {
    const pairs = [...attrs.matchAll(/([a-z]+)=(?:"([^"]*)"|\{(DOT)\})/g)]
      .map(([, name, value]) => `${name}=${value ?? dot}`)
    return `${tag} ${pairs.sort().join(' ')}`
  })
}

test('the start screen draws the same wordmark as Logo.tsx', (t) => {
  const dot = logo.match(/const DOT = '(#[0-9a-f]{6})'/)?.[1]
  const drawn = shapes(logo, dot)
  t.is(drawn.length, 8, 'the group and its seven shapes were read')
  t.alike(shapes(html), drawn)
  t.is(html.match(/<svg viewBox="([^"]+)"/)?.[1], logo.match(/viewBox="([^"]+)"/)?.[1], 'at the same proportions')
})

test('the start screen sits right after an empty #root, which is what shows and hides it', (t) => {
  t.ok(/<div id="root"><\/div>\s*(<!--[\s\S]*?-->\s*)?<main id="boot"/.test(html))
  t.ok(/#root:not\(:empty\) \+ #boot \{\s*display: none;/.test(css))
})

test('every slot BootScreen fills exists in the page', (t) => {
  const slots = [...bootScreen.matchAll(/slot\('([^']+)'\)/g)].map((m) => m[1])
  t.is(slots.length, 3)
  for (const id of slots) t.ok(html.includes(`id="${id}"`), id)
})
