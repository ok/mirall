import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { Instance } from '../instance.mjs'
import { makeReport, assert } from '../assert.mjs'

const SLOW = 'taking longer than usual to start'
const HELP = { role: 'link', contains: 'Get help' }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// The back end the app just spawned, frozen before it can answer: a start that hangs.
async function freezeBackEnd(instance, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (instance.proc?.pid) {
      const rows = execFileSync('ps', ['-Ao', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n')
      const row = rows.map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
        .find((m) => m && Number(m[2]) === instance.proc.pid && /bare/.test(m[3]) && !/Electron Helper/.test(m[3]))
      if (row) {
        process.kill(Number(row[1]), 'SIGSTOP')
        return Number(row[1])
      }
    }
    await sleep(10)
  }
  throw new Error('the app spawned no back end')
}

// What the start screen looks like right now, read from the page. `age` is the page's own clock.
async function look(instance) {
  const { result } = await instance.main.page('Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      const boot = document.getElementById('boot')
      const box = boot.querySelector('svg').getBoundingClientRect()
      const dot = boot.querySelector('.boot-dot')
      return {
        age: performance.now(),
        shown: getComputedStyle(boot).display !== 'none',
        clips: getComputedStyle(boot.querySelector('svg')).overflow !== 'visible',
        margin: box.x / innerWidth,
        logo: [box.x, box.y, box.width, box.height],
        offCentre: [box.x + box.width / 2 - innerWidth / 2, box.y + box.height / 2 - innerHeight / 2],
        dotDelays: dot.getAnimations().map((a) => a.effect.getTiming().delay),
        late: getComputedStyle(document.getElementById('boot-slow')).visibility,
        font: getComputedStyle(document.getElementById('boot-slow')).fontFamily,
        drag: getComputedStyle(boot.firstElementChild).getPropertyValue('-webkit-app-region'),
        starting: document.getElementById('boot-starting').textContent,
      }
    })()`,
  })
  return result.value
}

export default async function s226({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 1 })
  let pid = 0
  let early = null
  try {
    await r.ok('while the back end is silent: the logo in the middle, its dot active after a second, and no text', async () => {
      // Launching waits for something to act on, which this screen offers only once it is late.
      const launched = A.launch({ onboard: false })
      launched.catch(() => {})
      pid = await freezeBackEnd(A)
      while (!A.main) await sleep(20)
      while (!early?.starting) { early = await look(A).catch(() => null); await sleep(50) }
      assert(early.age < 9000, `the page was first read after ${early.age} ms, too late to see it early`)
      assert(early.shown, 'the start screen is not showing')
      assert(early.offCentre.every((d) => Math.abs(d) < 1), `the logo is off centre by ${early.offCentre}`)
      assert(early.margin > 0.149, `the logo leaves a margin of only ${early.margin} of the window`)
      assert(!early.clips, 'the logo cuts off the corner of its dot as it turns')
      assert(String(early.dotDelays) === '1000', `the dot starts moving after [${early.dotDelays}] ms, not one second`)
      assert(early.late === 'hidden', 'the late text shows from the start')
      assert(early.drag === 'drag', 'the window cannot be dragged')
      assert(early.starting === 'Starting Mirall', `screen readers hear "${early.starting}"`)
      await A.shot('s226-starting', runDir)
      await launched
    })
    await r.ok('after ten seconds the text and the link appear, and the logo has not moved', async () => {
      await A.waitText(SLOW, 20000)
      assert(await A.has(HELP), 'no link to the support page')
      const late = await look(A)
      assert(late.age >= 10000, `the text came after ${late.age} ms`)
      assert(late.late === 'visible', 'the late text is announced but not drawn')
      assert(late.font.includes('Manrope'), `the late text is set in ${late.font}`)
      assert(String(late.logo) === String(early.logo), `the logo moved from ${early.logo} to ${late.logo}`)
      // The tree has the text a frame before the window shows it.
      await sleep(200)
      await A.shot('s226-slow', runDir)
    })
    await r.ok('once the back end answers, the app takes over and nothing of the screen is left', async () => {
      process.kill(pid, 'SIGCONT')
      await A.waitText('Welcome to Mirall', 60000)
      assert(!(await look(A)).shown, 'the start screen is still showing')
      assert(!(await A.hasText(SLOW)), 'the late text is still there')
      assert(!(await A.has(HELP)), 'the late link is still there')
    })
  } catch {} finally {
    if (pid) try { process.kill(pid, 'SIGCONT') } catch {}
  }
  return { pass: r.summary(), instances: [A] }
}
