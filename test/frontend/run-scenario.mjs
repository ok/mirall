import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { startTestnet } from './testnet.mjs'
import { load } from './scenarios/index.mjs'
import { drainReports } from './assert.mjs'
import { background, WINDOWS } from './ax-support.mjs'
import { passedWindows } from './window-order.mjs'

// One scenario in a process of its own, forked by run.mjs: a scenario may set process-wide hooks
// (MIRALL_* limits) that must not reach the next one or the ones running beside it.

// What the scenario did to the user's desktop: took the focus, or put a test window in front of theirs.
async function desktopIntrusions(instances, key, runDir) {
  const live = instances.filter((i) => i.main)
  const states = await Promise.all(live.map((i) => i.main.windowState()))
  const ours = new Set(readdirSync(WINDOWS))
  const named = (pred) => live.filter((instance, k) => pred(states[k], instance)).map((i) => i.name).join(', ')
  const focused = named((state) => state.focused)
  const raised = named((state, i) => i.openedInFront || passedWindows(state, i.windowsInFront, ours).length > 0)
  if (raised) {
    mkdirSync(runDir, { recursive: true })
    const order = live.map((i, k) => ({ name: i.name, openedInFront: i.openedInFront, wereInFront: i.windowsInFront, ...states[k] }))
    writeFileSync(path.join(runDir, `${key}-window-order.json`), JSON.stringify(order, null, 2))
  }
  return [
    focused && `harness left a Mirall window focused (${focused})`,
    raised && `harness put a Mirall window in front of the user's windows (${raised})`,
  ].filter(Boolean)
}

async function keepFailureEvidence(key, instances, runDir) {
  mkdirSync(runDir, { recursive: true })
  for (const i of instances) {
    try { copyFileSync(i.logPath, path.join(runDir, `${key}-${i.name}.log`)) } catch {}
    if (i.windowId) await i.shot(`${key}-at-failure`, runDir).catch(() => {})
  }
}

async function runScenario(key, runDir) {
  const net = await startTestnet()
  const started = Date.now()
  const crashes = []
  let instances = []
  let passed = false
  try {
    const out = await (await load(key))({ runDir, bootstrap: net.bootstrap })
    passed = out.pass
    instances = out.instances ?? []
  } catch (e) {
    crashes.push(e.message)
  }
  // Before teardown, while the windows still exist.
  if (background()) crashes.push(...await desktopIntrusions(instances, key, runDir).catch((e) => [`desktop check failed: ${e.message}`]))
  const handedBack = instances.filter((i) => readFileSync(i.logPath, 'utf8').includes('[harness] gave the focus back'))
  if (handedBack.length > 0) console.log(`note  ${handedBack.map((i) => i.name).join(', ')} became the active app and gave the focus back`)
  const secs = Math.round((Date.now() - started) / 100) / 10
  const failedSteps = drainReports()
    .flatMap((r) => r.steps.filter((s) => !s.pass).map((s) => ({ label: s.label, err: s.err })))
  const pass = passed && crashes.length === 0
  if (!pass) await keepFailureEvidence(key, instances, runDir)
  await Promise.all(instances.map((i) => i.kill({ hard: true })))
  await net.destroy()
  return { key, pass, crash: crashes.join('; ') || null, failedSteps, secs }
}

const [key, runDir] = process.argv.slice(2)
const result = await runScenario(key, runDir)
process.send(result, () => process.exit(0))
