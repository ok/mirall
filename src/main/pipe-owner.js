'use strict'

// Whether a Windows named pipe is this user's, and the proof that what main then says goes to that
// same pipe: the client-side half of the check main makes before it uses a back end it did not
// start.
//
// Main cannot read a pipe's owner, so it starts the owner probe (src/worker/pipe-owner-probe.js) on
// the back end's runtime and takes its one-line answer. An owner check refuses what it cannot
// verify: a probe that exits, says anything but `owned`, or says nothing within the bound is a pipe
// that is not this user's.
//
// The probe judges a name, and a name can pass to another user's pipe once its server holds no
// handle on it. A client's open connection does not keep the name; the server's end of one does.
// So main opens a connection of its own first (the anchor) and, after the probe answered, asks a
// question on it under an id nobody could know beforehand. A reply means the server's end of the
// anchor was open after the check, so the name was the anchor's pipe throughout: the pipe judged is
// the pipe main is on. The same question is asked again once any later connection stands, before
// it is used (`confirm`): answered, that connection reached the verified pipe too.

const net = require('node:net')
const crypto = require('node:crypto')
const { StringDecoder } = require('node:string_decoder')
const { PIPE_OWNER_ANSWER } = require('../shared/contract/pipe-owner.js')
const { FRAME } = require('../shared/contract/ipc-frames.js')
const { helloFrame } = require('./worker-request.js')

// A probe starts, connects twice on this machine and answers; one that has not by now is wedged.
const ANSWER_MS = 5000
// A back end that serves answers a status question at once, during a boot too.
const CONFIRM_MS = 5000
const CONNECT_MS = 3000

/**
 * Asks the probe once.
 * @param {string} pipeName
 * @param {{ run: (pipeName: string) => import('node:stream').Duplex, answerMs?: number }} opts `run`
 *   starts the probe for a pipe and returns its spawn pipe, whose `destroy()` ends the process.
 * @returns {Promise<boolean>}
 */
function pipeOwnedBySelf(pipeName, { run, answerMs = ANSWER_MS }) {
  return new Promise((resolve) => {
    let probe = null
    let settled = false
    const settle = (owned) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { probe?.destroy() } catch {}
      resolve(owned)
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

/**
 * Main's own connection to a pipe, kept open. `confirm()` resolves when a question asked now is
 * answered on it, and rejects when it is not within the bound or the connection has ended.
 * @param {string} pipeName
 * @param {{ connect?: (target: string) => import('node:net').Socket, connectMs?: number, confirmMs?: number }} [opts]
 * @returns {Promise<{ confirm: () => Promise<void>, close: () => void } | null>} null when nothing accepts
 */
function openAnchor(pipeName, { connect = (target) => net.connect(target), connectMs = CONNECT_MS, confirmMs = CONFIRM_MS } = {}) {
  return new Promise((resolve) => {
    // id → how the question under it ends: answered, or not.
    const asked = new Map()
    let ended = false
    let socket = null
    const end = () => {
      if (ended) return
      ended = true
      clearTimeout(timer)
      try { socket?.destroy() } catch {}
      for (const { refuse } of asked.values()) refuse()
      asked.clear()
      resolve(null)
    }
    const timer = setTimeout(end, connectMs)
    try {
      socket = connect(pipeName)
    } catch {
      end()
      return
    }
    // Nothing is said on the connection until the first question: a pipe that fails the owner
    // check has heard nothing from main.
    let introduced = false
    const confirm = () => new Promise((answered, refused) => {
      if (ended) { refused(new Error('the pipe is no longer served')); return }
      if (!introduced) {
        introduced = true
        socket.write(JSON.stringify(helloFrame()) + '\n')
      }
      const id = 'anchor-' + crypto.randomBytes(16).toString('hex')
      const late = setTimeout(() => { asked.delete(id); refused(new Error('the pipe did not answer')) }, confirmMs)
      asked.set(id, {
        answer: () => { clearTimeout(late); answered() },
        refuse: () => { clearTimeout(late); refused(new Error('the pipe is no longer served')) },
      })
      socket.write(JSON.stringify({ id, type: 'identity:status' }) + '\n')
    })
    const decoder = new StringDecoder('utf8')
    let buffered = ''
    socket.on('data', (chunk) => {
      buffered += decoder.write(chunk)
      const lines = buffered.split('\n')
      buffered = lines.pop()
      for (const line of lines) {
        let frame
        try { frame = JSON.parse(line) } catch { continue }
        if (frame?.type === FRAME.KEEPALIVE) socket.write(JSON.stringify({ type: FRAME.KEEPALIVE_ACK }) + '\n')
        else if (frame?.type === FRAME.RESPONSE && asked.has(frame.id)) {
          const { answer } = asked.get(frame.id)
          asked.delete(frame.id)
          answer()
        }
      }
    })
    socket.on('error', end)
    socket.on('close', end)
    socket.once('connect', () => {
      clearTimeout(timer)
      resolve({ confirm, close: end })
    })
  })
}

/**
 * The pipe at `pipeName`, verified as this user's and proven to be the one main is connected to.
 * `confirm()` is asked once each later connection to the name stands, before it is used;
 * `release()` ends main's connection. Null when the pipe is not this user's or does not answer.
 * @param {string} pipeName
 * @param {{ run: (pipeName: string) => import('node:stream').Duplex, answerMs?: number, connect?: (target: string) => import('node:net').Socket, connectMs?: number, confirmMs?: number }} opts
 * @returns {Promise<{ release: () => void, confirm: () => Promise<void> } | null>}
 */
async function holdOwnedPipe(pipeName, { run, answerMs, ...anchorOpts }) {
  const anchor = await openAnchor(pipeName, anchorOpts)
  if (!anchor) return null
  try {
    if (!(await pipeOwnedBySelf(pipeName, { run, answerMs }))) throw new Error('not this user\'s pipe')
    await anchor.confirm()
    return { release: anchor.close, confirm: anchor.confirm }
  } catch {
    anchor.close()
    return null
  }
}

module.exports = { holdOwnedPipe, pipeOwnedBySelf, openAnchor }
