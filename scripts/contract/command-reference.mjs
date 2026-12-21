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

const EXAMPLES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..', 'cli', 'examples')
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

// What every command prints with `--json`: a promise to scripts, so it is spelled out once here.
const ENVELOPE = [
  '## Output for scripts',
  '',
  'With `--json`, a command prints one JSON object on standard output:',
  '',
  '- `actor`: who the command acted as. An empty string is the person using this computer; `null` means no back end answered, or the command needed none.',
  '- `result`: what the command did, in the shape shown for it below. Fields are only ever added.',
  '- `error`, instead of `result`, when it failed: `code` and `message`. The exit code says the same.',
  '- `restartRequired`: `true` when a change takes effect only once the back end restarts.',
  '',
  '```json',
  JSON.stringify({ actor: '', result: examples.find((example) => example.args.join(' ') === 'profile show').result }, null, 2),
  '```',
  '',
]

const top = help([])
console.log(['# The mirall command', '', '```', top.trimEnd(), '```', '', ...ENVELOPE, ...subcommands(top).flatMap((name) => section([name]))].join('\n'))
