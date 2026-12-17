// Respawn after a crash — without it every later request rejects after the IPC timeout — capped at
// 5 with exponential backoff. The streak resets only after a generation reached ready
// (recordReady): a boot loop accumulates to the cap, boot-work-die earns a fresh budget.
// WORKER_EXIT_UNSTABLE keeps a SEPARATE budget of 3 per 10 min that recordReady never clears (an
// unstable worker HAS reached ready, every time); only quiet time clears it.
// WORKER_EXIT_PROTOCOL_MISMATCH and WORKER_EXIT_ALREADY_RUNNING spend no budget at all: each is
// terminal on the first exit.
import {
  WORKER_EXIT_UNSTABLE, WORKER_EXIT_PROTOCOL_MISMATCH, WORKER_EXIT_ALREADY_RUNNING,
} from '../../shared/contract/exit-codes.js'

/**
 * @param {{ maxRetries?: number, baseDelayMs?: number, maxDelayMs?: number, maxUnstable?: number, unstableWindowMs?: number, now?: () => number }} [opts]
 */
export function makeRespawnPolicy({
  maxRetries = 5, baseDelayMs = 500, maxDelayMs = 5000,
  maxUnstable = 3, unstableWindowMs = 10 * 60 * 1000, now = Date.now,
} = {}) {
  let streak = 0
  let readySinceExit = false
  let unstableStreak = 0
  let lastUnstableAt = 0
  return {
    // Call on each worker exit, with the exit code. Returns { respawn, delayMs } and, when it
    // refuses, which terminal state the channel is in.
    /** @param {number | null} code @returns {{ respawn: boolean, delayMs: number, terminal?: 'protocol' | 'budget' | 'already-running' }} */
    onExit(code) {
      // Terminal by construction: the next generation would read the same bootstrap frame and
      // refuse it again, draining the budget to learn nothing.
      if (code === WORKER_EXIT_PROTOCOL_MISMATCH) return { respawn: false, delayMs: 0, terminal: 'protocol' }
      // So is another worker holding this profile: it is still there when the next one starts.
      if (code === WORKER_EXIT_ALREADY_RUNNING) return { respawn: false, delayMs: 0, terminal: 'already-running' }
      if (code === WORKER_EXIT_UNSTABLE) {
        const t = now()
        // A generation that ran clean for longer than the window means the previous unstable exit
        // was an incident, not a loop — start counting again rather than holding it against the
        // app for the rest of the session.
        if (lastUnstableAt && t - lastUnstableAt > unstableWindowMs) unstableStreak = 0
        lastUnstableAt = t
        if (unstableStreak >= maxUnstable) return { respawn: false, delayMs: 0, terminal: 'budget' }
        unstableStreak += 1
      }
      if (readySinceExit) streak = 0 // it booted + became ready, then died → fresh budget
      readySinceExit = false
      if (streak >= maxRetries) return { respawn: false, delayMs: 0, terminal: 'budget' }
      const delayMs = Math.min(baseDelayMs * 2 ** streak, maxDelayMs)
      streak += 1
      return { respawn: true, delayMs }
    },
    // Call when a (re)spawned worker reaches ready — proves this generation booted.
    recordReady() {
      readySinceExit = true
    },
  }
}

// What an exit MEANS, separated from the policy that budgets it. A restart the user asked for is
// not a crash: it spends no budget, and main — not this side — brings the next worker up. Pure, so
// the distinction is testable; ipc.ts reaches window.bridge and cannot be imported under Node.
/**
 * @param {{ shuttingDown: boolean, restartInFlight: boolean }} state
 * @returns {'ignore' | 'restart' | 'respawn'}
 */
export function exitDisposition({ shuttingDown, restartInFlight }) {
  if (shuttingDown) return 'ignore'
  return restartInFlight ? 'restart' : 'respawn'
}

// Main reports a socket that closed with no process exit it could see (a back end it did not
// start) as code 0 (window-connections.js), so a 0 is told as what it may be, not as an exit code.
/** @param {number} code */
export function describeExit(code) {
  if (code === 0) return 'the back end stopped or its connection closed'
  return `the back end exited with code ${code} (0x${(code >>> 0).toString(16)})`
}
