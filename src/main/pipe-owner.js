'use strict'

// Whether a Windows named pipe is owned by the user this process runs as: the client-side half of
// the owner check main makes before it uses a back end it did not start. Main cannot read a pipe's
// owner, so it starts the owner probe (src/worker/pipe-owner-probe.js) on the back end's runtime and
// takes its one-line answer. An owner check refuses what it cannot verify: a probe that exits, says
// anything but `owned`, or says nothing within the bound is a pipe that is not this user's.
//
// A verified pipe is held, not just answered for: the probe keeps the connection it read the owner
// from until `release()`, and while that connection is open the name cannot pass to another user's
// pipe. The caller greets the back end and hands it the key inside the hold.

const { PIPE_OWNER_ANSWER } = require('../shared/contract/pipe-owner.js')

// A probe starts, connects twice on this machine and answers; one that has not by now is wedged.
const ANSWER_MS = 5000

/**
 * @param {string} pipeName
 * @param {{ run: (pipeName: string) => import('node:stream').Duplex, answerMs?: number }} opts `run`
 *   starts the probe for a pipe and returns its spawn pipe, whose `destroy()` ends the process.
 * @returns {Promise<{ release: () => void } | null>}
 */
function holdOwnedPipe(pipeName, { run, answerMs = ANSWER_MS }) {
  return new Promise((resolve) => {
    let probe = null
    let settled = false
    const end = () => { try { probe?.destroy() } catch {} }
    const settle = (owned) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (!owned) end()
      resolve(owned ? { release: end } : null)
    }
    const timer = setTimeout(() => settle(false), answerMs)
    try {
      probe = run(pipeName)
    } catch {
      settle(false)
      return
    }
    let answer = ''
    probe.on('error', () => settle(false))
    probe.on('exit', () => settle(false))
    probe.on('close', () => settle(false))
    probe.on('data', (chunk) => {
      answer += chunk.toString('latin1')
      const newline = answer.indexOf('\n')
      if (newline !== -1) settle(answer.slice(0, newline) === PIPE_OWNER_ANSWER.OWNED)
    })
  })
}

module.exports = { holdOwnedPipe }
