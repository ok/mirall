'use strict'

// Finding a back end that already serves this profile, and opening its identity. A running back end
// leaves a run record beside its lock (src/shared/contract/run-record.js). The record is advisory:
// main uses the socket it names only once that socket is shown to be this user's and the back end
// behind it has answered a hello naming this profile's data folder and its version. Anything short of
// that is no back end at all, and the caller starts its own as it would without a record.

const fs = require('node:fs')
const path = require('node:path')
const { assertPrivateSocketDir } = require('./window-connections.js')
const { requestOverSocket, greetOverSocket } = require('./worker-request.js')
const { RUN_RECORD_FILE, parseRunRecord } = require('../shared/contract/run-record.js')
const { CODES, isIdentityLock } = require('../shared/contract/errors.js')

// A live listener on this machine accepts at once; a socket that refuses or is gone is stale, and
// that is known within the connect bound. One that accepted answers a hello before it serves anything
// else, but a boot can hold its loop for a long while (ipc-liveness.js), so the answer has a bound
// that covers a boot: past it the holder is live and unusable, which is no reason to start a second.
const PROBE_CONNECT_MS = 1000
const BUSY_ANSWER_MS = 60000
// A back end asked to shut down answers at once and is gone within its own shutdown bound; past
// this it is taken as still running, and whoever asked falls back on what it has.
const STOP_ANSWER_MS = 5000
const STOP_WITHIN_MS = 10000
const STOP_LOOK_MS = 250

const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\'

const NONE = Object.freeze({ verdict: 'none' })

/** @param {string} storage */
function runRecordFile(storage) {
  return path.join(path.dirname(storage), 'run', RUN_RECORD_FILE)
}

// Read synchronously: on a normal start there is no record, and the spawn that follows stays in the
// same turn as the request that asked for it.
/** @param {string} storage @returns {{ file: string, record: { socket: string, pid: number, version: string } } | null} */
function readRunRecord(storage) {
  const file = runRecordFile(storage)
  try {
    const record = parseRunRecord(fs.readFileSync(file, 'utf8'))
    return record ? { file, record } : null
  } catch {
    return null
  }
}

// A file's owner holds for as long as its private folder does, so a POSIX socket has nothing to
// hold and no later connection to confirm.
const NOTHING_HELD = Object.freeze({ release: null, confirm: null })

// Whoever can write the record's folder or the socket's chooses what main talks to. On POSIX both
// folders must be this user's alone and the socket this user's own. On Windows the pipe's owner must
// be this user, as `holdPipe` reads it; an owner it cannot read is not this user. A pipe's name can
// pass to another user's pipe once its server is gone, so a verified pipe comes back with main's own
// connection to it (pipe-owner.js): `confirm()` proves a later connection reached that same pipe,
// `release()` ends main's. Null when the owner is not verified.
async function verifyOwner(file, socketPath, { platform, holdPipe }) {
  try {
    if (platform === 'win32') {
      if (!socketPath.startsWith(WINDOWS_PIPE_PREFIX)) return null
      const hold = await holdPipe(socketPath)
      return typeof hold?.release === 'function' && typeof hold.confirm === 'function' ? hold : null
    }
    if (!path.isAbsolute(socketPath)) return null
    assertPrivateSocketDir(file, platform)
    assertPrivateSocketDir(socketPath, platform)
    const st = fs.lstatSync(socketPath)
    return st.isSocket() && st.uid === process.getuid() ? NOTHING_HELD : null
  } catch {
    return null
  }
}

// Nothing reads a pipe's owner unless the caller brings what does.
const noPipeReader = async () => null

// The data folder the record sits in, as the back end states its own: both resolved, so a symlinked
// or relative spelling of one folder is the same folder. A folder that cannot be resolved is none.
function realDataDir(file) {
  try {
    return fs.realpathSync.native(path.dirname(path.dirname(file)))
  } catch {
    return null
  }
}

/**
 * What serves the profile a run record was read for: nothing main may use ('none'), a back end of
 * this user's for this data folder at exactly `version` on this build's `channel` ('attach'), one at
 * another version or on another channel ('other-version'), or one that accepted and has not answered within a boot's bound ('busy'). Main
 * neither uses nor replaces the last two. An 'attach' for a pipe carries `confirm` and `release`
 * (verifyOwner): the caller confirms every connection it makes to the pipe before using it, and
 * releases when it lets go of the back end.
 * @param {{ file: string, record: { socket: string } }} found
 * @param {{ version: string, channel?: string, platform?: string, holdPipe?: (pipeName: string) => Promise<{ release: () => void, confirm: () => Promise<void> } | null>, greet?: typeof greetOverSocket, busyAnswerMs?: number, dataDirOf?: (file: string) => string | null }} opts
 * @returns {Promise<{ verdict: 'none' } | { verdict: 'attach', socket: string, release?: () => void, confirm?: () => Promise<void> } | { verdict: 'other-version', version: string | null } | { verdict: 'busy' }>}
 */
async function probeRunRecord(found, { platform = process.platform, holdPipe = noPipeReader, ...opts }) {
  const hold = await verifyOwner(found.file, found.record.socket, { platform, holdPipe })
  if (!hold) return NONE
  let verdict = NONE
  try {
    verdict = await greetVerdict(found, { ...opts, confirm: hold.confirm })
  } finally {
    if (verdict.verdict !== 'attach') hold.release?.()
  }
  return verdict.verdict === 'attach' && hold.release ? { ...verdict, release: hold.release, confirm: hold.confirm } : verdict
}

async function greetVerdict({ file, record }, { version, channel, greet = greetOverSocket, busyAnswerMs = BUSY_ANSWER_MS, dataDirOf = realDataDir, confirm = null }) {
  let ack
  try {
    ack = await greet(record.socket, { connectTimeoutMs: PROBE_CONNECT_MS, answerTimeoutMs: busyAnswerMs, ...(confirm ? { confirm } : {}) })
  } catch (err) {
    return err?.unanswered ? { verdict: 'busy' } : NONE
  }
  // A record copied or moved with its folder names another profile's socket: that back end serves
  // another store, and is never handed this profile's key.
  const ours = dataDirOf(file)
  if (!ours || ack?.dataDir !== ours) return NONE
  const theirs = typeof ack?.appVersion === 'string' ? ack.appVersion : null
  // The same text on another channel is another build: a back end started from a source checkout
  // runs as a development build, with the test levers and signing key an installed app refuses.
  if (theirs !== version || ack?.channel !== channel) return { verdict: 'other-version', version: theirs }
  return { verdict: 'attach', socket: record.socket }
}

/** The record at `storage` read and probed: probeRunRecord's verdict, or 'none' without a record. */
async function discoverBackend(storage, opts) {
  const found = readRunRecord(storage)
  return found ? probeRunRecord(found, opts) : NONE
}

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

// Asks the back end serving this profile to shut down, whatever its version, and waits for it to be
// gone: the clean stop of a back end main did not start. Only one that passed the owner check and
// states this data folder is asked. True once it no longer answers; false when there was none to
// ask, it refused, or it is still there past the bound.
/** @param {string} storage @param {{ platform?: string, holdPipe?: (pipeName: string) => Promise<{ release: () => void, confirm: () => Promise<void> } | null>, request?: typeof requestOverSocket, greet?: typeof greetOverSocket, withinMs?: number, dataDirOf?: (file: string) => string | null }} [opts] */
async function stopServing(storage, { platform = process.platform, holdPipe = noPipeReader, request = requestOverSocket, greet = greetOverSocket, withinMs = STOP_WITHIN_MS, dataDirOf = realDataDir } = {}) {
  const found = readRunRecord(storage)
  if (!found) return false
  const { socket } = found.record
  const hold = await verifyOwner(found.file, socket, { platform, holdPipe })
  if (!hold) return false
  const bounds = { connectTimeoutMs: PROBE_CONNECT_MS, answerTimeoutMs: STOP_ANSWER_MS, ...(hold.confirm ? { confirm: hold.confirm } : {}) }
  try {
    const ack = await greet(socket, bounds)
    const ours = dataDirOf(found.file)
    if (!ours || ack?.dataDir !== ours) return false
    await request(socket, 'shutdown', {}, bounds)
  } catch {
    hold.release?.()
    return false
  }
  try {
    return await goneWithin(withinMs, () => greet(socket, bounds))
  } finally {
    hold.release?.()
  }
}

// True once a greeting is refused: nobody listens. One accepted and left unanswered is a back end
// still closing.
async function goneWithin(withinMs, greet) {
  for (let waited = 0; waited < withinMs; waited += STOP_LOOK_MS) {
    await pause(STOP_LOOK_MS)
    try { await greet() } catch (err) { if (!err?.unanswered) return true }
  }
  return false
}

// Hands the back end its key. True once the identity opened; false when the back end took the key
// and locked on it (a lock code), which leaves it serving the locked screen's recoveries. Anything
// else is an error: the back end did not take the key. The reply waits for the whole boot, so it
// has no deadline here.
async function handKey(socketPath, { kek, relaySeed }, { request = requestOverSocket } = {}) {
  if (!kek) throw new Error('no identity key to hand the worker')
  try {
    await request(socketPath, 'identity:unlock', { kek, ...(relaySeed ? { relaySeed } : {}) })
    return true
  } catch (err) {
    if (isIdentityLock(err.code)) return false
    throw err
  }
}

// A back end main did not start may already have its identity open, and then it is sent nothing.
// One that waits for its key, or is locked by a key that could not open it, is handed this app's
// key, as a spawned one is. The answer is handKey's. Another client may have handed a key between
// the status and the unlock: the unlock is then refused as not waiting, and the identity that boot
// opened is the answer. `stop()` is asked before the key goes out.
async function openIdentity(socketPath, key, { request = requestOverSocket, stop = () => false } = {}) {
  const status = await request(socketPath, 'identity:status')
  if (!status?.locked) return true
  if (stop()) throw new Error('the app is quitting')
  try {
    return await handKey(socketPath, key, { request })
  } catch (err) {
    if (err?.code !== CODES.NOT_AUTHORIZED) throw err
    const now = await request(socketPath, 'identity:status')
    if (now && !now.locked) return true
    throw err
  }
}

module.exports = { readRunRecord, probeRunRecord, discoverBackend, stopServing, openIdentity, handKey }
