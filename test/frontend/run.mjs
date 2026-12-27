import { execFileSync, fork, spawn } from 'node:child_process'
import { rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import path from 'node:path'
import { SCENARIOS } from './scenarios/index.mjs'
import { WORK } from './paths.mjs'
import { agentDesktopTooOld, MIN_AGENT_DESKTOP } from './preflight.mjs'
import { driver, WINDOWS } from './ax-support.mjs'
import { agentDesktopReadsDescriptions } from './description-probe.mjs'

const REPO = path.resolve(import.meta.dirname, '../..')
const runDir = path.join(REPO, 'test/frontend/evidence', new Date().toISOString().replace(/[:.]/g, '-'))
const args = process.argv.slice(2)
if (args.includes('--foreground')) process.env.FE_MODE = 'foreground'
const foreground = process.env.FE_MODE === 'foreground'
const driverArg = args.find((a) => a.startsWith('--driver='))
if (driverArg) process.env.FE_DRIVER = driverArg.slice('--driver='.length)

// Fail fast on an environment that can't drive the UI, instead of letting every
// scenario stall for 90s on "Mirall window never appeared" / STALE_REF.
//
// The floor and why it sits where it does live in preflight.mjs.
function preflight() {
  let version, perms
  try {
    version = JSON.parse(execFileSync('agent-desktop', ['version'], { encoding: 'utf8' })).data.version
  } catch {
    throw new Error(`agent-desktop not found on PATH. Install it: npm install -g agent-desktop@${MIN_AGENT_DESKTOP}`)
  }
  if (agentDesktopTooOld(version)) {
    throw new Error(
      `agent-desktop ${version} is too old for this harness (>= ${MIN_AGENT_DESKTOP}).\n` +
      'Upgrade:  npm install -g agent-desktop@latest',
    )
  }
  try {
    perms = JSON.parse(execFileSync('agent-desktop', ['permissions'], { encoding: 'utf8' })).data
  } catch {}
  if (perms && perms.accessibility?.state !== 'granted') {
    throw new Error(
      'agent-desktop lacks Accessibility permission. Grant it to the app that launches the\n' +
      'tests (e.g. your terminal) in System Settings > Privacy & Security > Accessibility,\n' +
      'plus Screen Recording for screenshots, then restart that app.',
    )
  }
  if (perms && perms.screen_recording?.state !== 'granted') {
    console.error('warning: no Screen Recording permission — evidence screenshots will fail')
  }
}

// While the screen saver or the lock screen is up, macOS exposes no window's accessibility tree:
// every scenario then fails on "not exposed through accessibility" until someone touches the
// machine. Hold the display awake for as long as this process lives.
function keepDisplayAwake() {
  if (process.platform !== 'darwin') return
  spawn('caffeinate', ['-d', '-i', '-w', String(process.pid)], { stdio: 'ignore' }).unref()
}

// agent-desktop keeps sessions, per-snapshot refmaps and locks under one state root and never prunes
// it; a bloated store taxes every snapshot. Give each run a fresh root inside the work dir, which is
// wiped at the start of the next run, so nothing leaks between runs or into ~/.agent-desktop.
function isolateAgentDesktopState() {
  const home = path.join(WORK, 'agent-desktop')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  process.env.AGENT_DESKTOP_HOME = home
}

// Scenarios that read a button's description fail one by one without this, spread over a full run.
// A picked run only warns: most scenarios read no description.
async function checkDescriptions(picked) {
  if (await agentDesktopReadsDescriptions()) return
  const message = 'the agent-desktop on PATH cannot read a button\'s description (aria-describedby), so scenarios that check one will fail.\n' +
    'Put a build that can first on PATH: see "Button descriptions" in test/frontend/README.md.'
  if (!picked) throw new Error(message)
  console.error(`warning: ${message}`)
}

const pick = args.filter((a) => !a.startsWith('--'))
const keys = pick.length ? pick : SCENARIOS.map((s) => s.key)

// key → scenario file slug (s4 → s4-transfer) for the progress banner.
const slugByKey = Object.fromEntries(SCENARIOS.map((s) => [s.key, s.slug]))

// agent-desktop builds one inventory of every window and acts on one app at a time, so only the
// chromium driver runs side by side.
function workerCount() {
  if (driver() === 'agent-desktop') return 1
  const asked = args.find((a) => a.startsWith('--workers='))
  const count = asked ? Number(asked.slice('--workers='.length)) : Math.min(4, Math.floor(availableParallelism() / 2))
  if (!Number.isInteger(count)) throw new Error(`${asked}: not a number of workers`)
  return Math.max(1, count)
}

// Last durations per scenario, so the long ones start first and none is left running alone at the end.
const DURATIONS = path.join(REPO, 'test/frontend/evidence/durations.json')
function readDurations() {
  try { return JSON.parse(readFileSync(DURATIONS, 'utf8')) } catch { return {} }
}

function longestFirst(list) {
  const known = readDurations()
  const secs = (key) => known[key] ?? Number.MAX_SAFE_INTEGER
  return [...list].sort((a, b) => secs(b) - secs(a))
}

function rememberDurations(results) {
  const passed = results.filter((r) => r.pass).map((r) => [r.key, r.secs])
  mkdirSync(path.dirname(DURATIONS), { recursive: true })
  writeFileSync(DURATIONS, JSON.stringify({ ...readDurations(), ...Object.fromEntries(passed) }))
}

// `live` streams the scenario's output; side by side it is held back so scenarios do not interleave.
function runInChild(key, live) {
  return new Promise((resolve) => {
    const child = fork(path.join(import.meta.dirname, 'run-scenario.mjs'), [key, runDir], { stdio: live ? 'inherit' : ['ignore', 'pipe', 'pipe', 'ipc'] })
    let output = ''
    let result = null
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk) => { output += chunk })
    child.on('message', (message) => { result = message })
    child.on('close', (code, signal) => resolve({
      output,
      result: result ?? { key, pass: false, crash: `the scenario process ended early (${signal ?? code})`, failedSteps: [], secs: 0 },
    }))
  })
}

;(async () => {
  if (driver() === 'agent-desktop') preflight()
  keepDisplayAwake()
  rmSync(WORK, { recursive: true, force: true })
  mkdirSync(WINDOWS, { recursive: true })
  isolateAgentDesktopState()
  if (driver() === 'agent-desktop') await checkDescriptions(pick.length > 0)
  console.log(`mode: ${foreground ? 'foreground (raises windows, real keystrokes)' : 'background (the desktop stays yours)'}, driver: ${driver()}`)
  if (!args.includes('--no-build')) execFileSync('npm', ['run', 'build'], { cwd: REPO, stdio: 'inherit' })
  const workers = workerCount()
  const started = Date.now()
  const queue = longestFirst(keys)
  const results = []
  const total = queue.length
  console.log(`running ${total} scenario${total === 1 ? '' : 's'}, ${workers} at a time`)
  await Promise.all(Array.from({ length: workers }, async () => {
    while (queue.length) {
      const key = queue.shift()
      const { result, output } = await runInChild(key, workers === 1)
      results.push(result)
      if (output) console.log(`\n──── ${slugByKey[key] ?? key} ────\n${output.trimEnd()}`)
      console.log(`${result.pass ? 'ok  ' : 'FAIL'} ${slugByKey[key] ?? key} ${result.secs}s (${results.length}/${total})`)
    }
  }))
  results.sort((a, b) => keys.indexOf(a.key) - keys.indexOf(b.key))
  rememberDurations(results)

  // Aggregate summary — same shape as the unit/integration TAP tally, so a failed
  // scenario (and the exact step that failed) is visible at a glance.
  console.log('\n──────── Frontend test summary ────────')
  for (const r of results) {
    console.log(`${r.pass ? 'ok  ' : 'FAIL'} ${r.key.padEnd(6)} ${String(r.secs).padStart(6)}s`)
    if (r.crash) console.log(`       ↳ crashed: ${r.crash}`)
    for (const s of r.failedSteps) console.log(`       ↳ ${s.label}${s.err ? ' — ' + s.err : ''}`)
  }
  const passed = results.filter((r) => r.pass).length
  const failed = results.filter((r) => !r.pass).map((r) => r.key)
  const wall = Math.round((Date.now() - started) / 1000)
  console.log(`\nscenarios = ${passed}/${results.length} passed in ${Math.floor(wall / 60)}m${wall % 60}s`)
  if (failed.length) console.log(`failed: ${failed.join(', ')}`)
  console.log(`\nevidence: ${runDir}`)
  process.exit(failed.length === 0 ? 0 : 1)
})()
