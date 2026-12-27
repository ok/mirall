// Runs the integration suite as one bare PROCESS per test file, `--jobs` of them at a time.
//
// brittle's own `-j` is threads inside a single process: one fd table, one file-lock namespace, one
// heap for 200 files. Any file that dies from an unhandled rejection takes the whole run with it,
// and Bare aborts before brittle can print a summary — so the log names no test, no file and no
// totals. Process isolation makes every death attributable to the file it happened in, bounds it to
// that file, and is what lets a failed file be retried on its own.
//
// Usage: node test/bare-runner.mjs [--jobs N] [--retries N] [--report FILE] [--shard-label L]
//        [--file-timeout MS] <file|dir/*.suffix> ...
import { execFile, spawn } from 'child_process'
import { accessSync, chmodSync, constants, mkdirSync, writeFileSync } from 'fs'
import { createRequire } from 'module'
import path from 'path'
import { resolveFiles } from './helpers/test-files.mjs'
import { openTestTemp } from './helpers/test-temp.mjs'

// A file that produces nothing for this long is not slow, it is wedged: brittle's own per-test
// timeout (30s by default, and never more than a few minutes where a test sets its own) has had
// every chance to fire first.
const FILE_TIMEOUT_MS = 15 * 60 * 1000
const STACK_LINES = 150

const flags = { jobs: 4, retries: 0, report: null, shardLabel: '1', fileTimeout: FILE_TIMEOUT_MS }
const files = resolveFiles(readFlags(process.argv.slice(2)))

function readFlags(argv) {
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--jobs' || arg === '-j') flags.jobs = Number(argv[++i])
    else if (arg === '--retries') flags.retries = Number(argv[++i])
    else if (arg === '--report') flags.report = argv[++i]
    else if (arg === '--shard-label') flags.shardLabel = argv[++i]
    else if (arg === '--file-timeout') flags.fileTimeout = Number(argv[++i])
    else if (arg.startsWith('-')) fail(`unknown flag: ${arg}`)
    else rest.push(arg)
  }
  if (!Number.isInteger(flags.jobs) || flags.jobs < 1) fail('--jobs takes a positive integer')
  if (!Number.isInteger(flags.retries) || flags.retries < 0) fail('--retries takes a non-negative integer')
  if (!Number.isInteger(flags.fileTimeout) || flags.fileTimeout < 1) fail('--file-timeout takes a positive integer')
  if (rest.length === 0) fail('usage: node test/bare-runner.mjs [--jobs N] <file|dir/*.suffix> ...')
  return rest
}

function fail(message) {
  console.error(`Error: ${message}`)
  process.exit(1)
}

// The platform's bare binary itself, not bare-runtime's launcher or a node_modules/.bin entry: those
// put a process in between, and a kill would reach only that one. The test would live on and hold
// the output pipes open, and the run would wait for it.
const BARE = createRequire(import.meta.url)('bare-runtime')('bare')
// The package ships it without the executable bit; the launcher sets that on its first start.
try { accessSync(BARE, constants.X_OK) } catch { chmodSync(BARE, 0o755) }
const BRITTLE_ENTRY = path.join('node_modules', 'brittle', 'brittle-bare.js')

// node_modules/.bin is on PATH for a script npm runs, but not for a direct
// `node test/bare-runner.mjs`. A test that starts `bare` by name gets it either way.
const testTemp = openTestTemp()
process.on('exit', testTemp.dispose)

function childEnv() {
  const bin = path.resolve('node_modules/.bin')
  return { ...process.env, ...testTemp.env, PATH: `${bin}${path.delimiter}${process.env.PATH || ''}` }
}

function runFile(file) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const child = spawn(BARE, [BRITTLE_ENTRY, file], {
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })

    let wedged = null
    const killer = setTimeout(async () => {
      wedged = `no exit after ${flags.fileTimeout}ms`
      // A process the test itself started can hold the pipes too, and must not keep the run waiting.
      child.once('exit', () => { child.stdout.destroy(); child.stderr.destroy() })
      const stack = await stackOf(child.pid)
      output += `\n# bare runner: ${wedged} — killed\n${stack}`
      child.kill('SIGKILL')
    }, flags.fileTimeout)

    child.on('error', (err) => {
      clearTimeout(killer)
      resolve({ file, ok: false, why: err.message, passed: 0, total: 0, ms: Date.now() - startedAt, output })
    })
    child.on('close', (code, signal) => {
      clearTimeout(killer)
      const result = verdict(code, signal, output)
      if (wedged) Object.assign(result, { ok: false, why: wedged })
      resolve({ file, ...result, ms: Date.now() - startedAt, output })
    })
  })
}

// Where a wedged process is stuck, which its own output cannot say. Only macOS ships a tool for it.
function stackOf(pid) {
  if (process.platform !== 'darwin') return Promise.resolve('')
  return new Promise((resolve) => {
    execFile('sample', [String(pid), '1', '-file', '/dev/stdout'], { timeout: 30_000 }, (err, stdout) => {
      const graph = stdout.slice(Math.max(0, stdout.indexOf('Call graph:')))
      resolve(graph ? graph.split('\n').slice(0, STACK_LINES).join('\n') + '\n' : `# no stack: ${err?.message}\n`)
    })
  })
}

// A run is good only if brittle got far enough to say so, about at least one test. Both of the
// other shapes exit 0 and read as a pass to an exit-code check: a process that left before its
// tests did, and a file whose tests never registered at all.
function verdict(code, signal, output) {
  const summary = /^# tests = (\d+)\/(\d+) pass$/m.exec(output)
  const counted = summary ? { passed: Number(summary[1]), total: Number(summary[2]) } : { passed: 0, total: 0 }
  if (signal) return { ok: false, why: `killed by ${signal}`, ...counted }
  if (code !== 0) return { ok: false, why: `exit ${code}`, ...counted }
  if (!summary || !/^# ok$/m.test(output)) return { ok: false, why: 'exited 0 without a brittle summary', ...counted }
  if (counted.total === 0) return { ok: false, why: 'registered no tests', ...counted }
  return { ok: true, why: 'ok', ...counted }
}

async function runAll(queue, jobs) {
  const results = []
  let next = 0
  const worker = async () => {
    while (next < queue.length) {
      const file = queue[next++]
      const result = await runFile(file)
      results.push(result)
      console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${file} (${result.ms}ms${result.ok ? '' : `, ${result.why}`})`)
      if (!result.ok) process.stdout.write(result.output)
    }
  }
  await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, worker))
  return results
}

console.log(`bare runner: ${files.length} file(s), ${flags.jobs} at a time, one process each`)
const first = await runAll(files, flags.jobs)
const failed = first.filter((r) => !r.ok).map((r) => r.file).sort()

const entries = []
let hardFailures = failed
if (failed.length > 0 && flags.retries > 0) {
  console.log(`\nretrying ${failed.length} failed file(s) once, one at a time:\n`)
  const retried = await runAll(failed, 1)
  hardFailures = retried.filter((r) => !r.ok).map((r) => r.file).sort()
  for (const r of retried) entries.push({ file: r.file, attempts: 2, passedOnRetry: r.ok })
}

if (flags.report) {
  mkdirSync(path.dirname(flags.report), { recursive: true })
  writeFileSync(flags.report, JSON.stringify({ shard: flags.shardLabel, files: entries }) + '\n')
}

// The per-file totals are re-stated as one line: a suite that only ever reported per file cannot
// say whether a shard shrank, which is the same blindness as a run with no summary at all.
const tests = first.reduce((sum, r) => ({ passed: sum.passed + r.passed, total: sum.total + r.total }), { passed: 0, total: 0 })
const passedOnRetry = entries.filter((e) => e.passedOnRetry).map((e) => e.file)
console.log(`\nbare runner: ${files.length - hardFailures.length}/${files.length} file(s), ${tests.passed}/${tests.total} test(s) passed`)
if (passedOnRetry.length > 0) console.log(`passed only on retry: ${passedOnRetry.join(' ')}`)
if (hardFailures.length > 0) {
  console.log(`failed: ${hardFailures.join(' ')}`)
  process.exit(1)
}
