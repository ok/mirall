// Prints the `mirall` command's reference as Markdown, from the binary's own help and the recorded
// examples (cli/examples), for the website's docs.
//   node scripts/contract/command-reference.mjs <path to a built mirall> > reference.md
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'

const binary = process.argv[2]
if (!binary) {
  console.error('usage: command-reference.mjs <path to a built mirall>')
  process.exit(2)
}

const EXAMPLES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli', 'examples')
const examples = fs.readdirSync(EXAMPLES).filter((name) => name.endsWith('.json')).sort()
  .map((name) => JSON.parse(fs.readFileSync(path.join(EXAMPLES, name), 'utf8')))

const help = (words) => execFileSync(binary, [...words, '--help'], { encoding: 'utf8' })

function subcommands(text) {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line === 'Commands:')
  if (start < 0) return []
  const names = []
  for (const line of lines.slice(start + 1)) {
    const match = /^ {2}([a-z][a-z-]*)\s/.exec(line)
    if (!match) break
    if (match[1] !== 'help') names.push(match[1])
  }
  return names
}

const quote = (word) => (/^[\w./:=-]+$/.test(word) ? word : `"${word}"`)

function section(words) {
  const text = help(words)
  const subs = subcommands(text)
  if (subs.length > 0) return subs.flatMap((name) => section([...words, name]))
  const out = [`## mirall ${words.join(' ')}`, '', '```', text.trimEnd(), '```', '']
  const shown = examples.find((example) => !example.error && words.every((word) => example.args.includes(word)))
  if (shown) {
    out.push('Example:', '', '```', `$ mirall ${shown.args.map(quote).join(' ')}`, shown.text, '```', '')
    out.push('With `--json`, `result` is:', '', '```json', JSON.stringify(shown.result, null, 2), '```', '')
  }
  return out
}

const top = help([])
console.log(['# The mirall command', '', '```', top.trimEnd(), '```', '', ...subcommands(top).flatMap((name) => section([name]))].join('\n'))
