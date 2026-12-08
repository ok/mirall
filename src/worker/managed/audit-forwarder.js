// Sends the Activity Log to the organization while its applied configuration locks forwarding on,
// as audit-ingest signed with the reporter's instance key. Forwarding starts at the row that records
// the lock and never sends what came before; the position lives in the audit bee, and losing the
// lock, Leave or another license drops it. Nothing goes out until a report naming the applied
// configuration was accepted, because the Console decides from the configuration last reported.
//
// Like the reporter: one request at a time, and a stop opens a new generation, so a late answer
// changes nothing. Nothing awaits a request here: recording, reports, Leave and shutdown never wait
// on forwarding. Why each answer is handled as it is: .claude/solution-architecture.md.
import sodium from 'sodium-native'
import b4a from 'b4a'
import { getManagedOverlay } from '../../shared/core/managed-overlay.js'
import { getManagedLevers } from '../../shared/core/runtime-config.js'
import { nextSeqAfterQueued, setAppendListener } from '../../shared/audit/audit-log.js'
import { clearForwardPosition, readForwardPosition, readRecordsFrom, writeForwardPosition } from '../../shared/audit/audit-forward-state.js'
import { AUDIT_BATCH_MAX, CALL, NONCE_BYTES, auditIngestBody, signedHeaders } from '../../shared/managed/upward.js'
import { postUpward } from '../../shared/managed/upward-client.js'
import { jitter } from '../../shared/managed/console-request.js'
import { effectiveApiUrl } from '../../shared/managed/managed-state.js'

const FIRST_RETRY_MS = 60_000
const MAX_RETRY_MS = 60 * 60_000
const REQUEST_TIMEOUT_MS = 15_000

const random = (n) => {
  const out = b4a.alloc(n)
  sodium.randombytes_buf(out)
  return out
}
const isLocked = () => getManagedOverlay()?.settings['audit.forwardingEnabled'] === true

// A batch is passed over only when the Console itself refused it: a 4xx whose body names the
// Console's error. A 4xx without one came from something in between (a gateway, a filter, a proxy)
// and says nothing about the batch, and neither does a timeout or a too-early answer; those are
// tried again, so an outage in between never costs the events behind it.
function refusedByConsole(status, error) {
  return status >= 400 && status < 500 && status !== 408 && status !== 425 && status !== 429 && typeof error === 'string' && error !== ''
}

export class AuditForwarder {
  constructor({ timers, log, reporter, getState }) {
    this.timers = timers
    this.log = log
    this.reporter = reporter
    this.getState = getState
    this.on = false
    this.generation = 0
    this.timer = null
    this.busy = false
    this.dirty = false
    // The configuration named by the last report accepted in this process.
    this.reported = null
    // A 404 or a 410: nothing more until a configuration is newly applied or the app starts again.
    this.halted = false
    this.failures = 0
    this.sending = Promise.resolve()
    this.positions = Promise.resolve()
  }

  // At boot and with every configuration applied or accepted, before the row that records it: the
  // position of a first start is the seq that row is given.
  reconsider() {
    this.stop()
    this.halted = false
    if (!isLocked()) {
      this.forget()
      return
    }
    this.on = true
    setAppendListener(() => this.noteActivity())
    const start = nextSeqAfterQueued()
    this.serial(async () => {
      if ((await readForwardPosition()) === null) await writeForwardPosition(await start)
    })
    this.schedule(0)
  }

  // Forwarding ends and its position goes, so a later lock starts anew.
  forget() {
    this.stop()
    this.reported = null
    return this.serial(clearForwardPosition)
  }

  stop() {
    this.on = false
    this.generation += 1
    this.timers.clear(this.timer)
    this.timer = null
    this.dirty = false
    this.failures = 0
  }

  close() {
    this.stop()
    setAppendListener(null)
  }

  reportAccepted(profileVersionId) {
    this.reported = profileVersionId
    if (this.ready()) this.schedule(0)
  }

  ready() {
    const applied = this.getState()?.applied?.profileVersionId ?? null
    return this.on && !this.halted && applied !== null && this.reported === applied && this.reporter.signingKey() !== null
  }

  // Sent about a minute after new activity, so rows go in batches. An armed timer, a retry's
  // backoff included, stays as it is.
  noteActivity() {
    if (this.busy) this.dirty = true
    else if (!this.timer && this.ready()) this.schedule(getManagedLevers().forwardDelayMs)
  }

  schedule(delayMs) {
    this.timers.clear(this.timer)
    const generation = this.generation
    this.timer = this.timers.setTimeout(() => {
      this.timer = null
      this.sending = this.sending.then(() => this.tick(generation)).catch((err) => this.log.warn('activity not forwarded:', err?.message))
    }, delayMs)
  }

  async tick(generation) {
    if (generation !== this.generation || !this.ready()) return
    this.busy = true
    try {
      await this.forward(generation)
    } finally {
      this.busy = false
      if (this.dirty && !this.timer && generation === this.generation) {
        this.dirty = false
        this.schedule(getManagedLevers().forwardDelayMs)
      }
    }
  }

  async forward(generation) {
    const from = await this.position()
    if (from === null) return
    const records = await readRecordsFrom(from, AUDIT_BATCH_MAX)
    if (generation !== this.generation || !records.length) return
    const res = await this.send(records, generation)
    if (!res || generation !== this.generation) return
    await this.settle(res, records, generation)
  }

  // A position gone while forwarding is on (the log was emptied) starts again at the next seq.
  async position() {
    let from = null
    await this.serial(async () => {
      from = await readForwardPosition()
      if (from !== null) return
      from = await nextSeqAfterQueued()
      await writeForwardPosition(from)
    })
    return from
  }

  async send(records, generation) {
    const body = b4a.from(JSON.stringify(auditIngestBody(records)))
    let skewRetried = false
    for (;;) {
      const res = await this.post(body)
      if (!res || generation !== this.generation) return null
      if (res.error !== 'clock_skew' || res.serverTime === null || skewRetried) return res
      this.reporter.correctClock(res.serverTime)
      skewRetried = true
    }
  }

  async post(body) {
    const keyPair = this.reporter.signingKey()
    const state = this.getState()
    if (!keyPair || !state) return null
    const timestamp = this.reporter.timestamp()
    const nonce = random(NONCE_BYTES)
    const headers = signedHeaders({ call: CALL.AUDIT, keyPair, timestamp, nonce, body })
    return postUpward({ apiUrl: effectiveApiUrl(state), call: CALL.AUDIT, headers, body, timers: this.timers, timeoutMs: REQUEST_TIMEOUT_MS })
  }

  // The log line carries the status, the error code and the field the Console names, never an event.
  async settle(res, records, generation) {
    const { status, error, detail } = res
    if (status >= 200 && status < 300) return this.advance(records, generation)
    if (status === 403 && error === 'forwarding_off') {
      this.log.warn('activity forwarding waits for the next report:', status, error)
      this.reported = null
    } else if (status === 404 || status === 410) {
      this.log.warn('activity forwarding stopped:', status, error ?? '')
      this.halted = true
      if (status === 410) this.reporter.changed()
    } else if (status === 401) {
      this.log.warn('activity forwarding waits for the next report:', status, error ?? '')
      this.reported = null
      this.reporter.changed()
    } else if (refusedByConsole(status, error)) {
      this.log.warn('forwarded activity refused:', status, error ?? '', detail ?? '')
      return this.advance(records, generation)
    } else {
      this.retry(res.retryAfterMs)
    }
  }

  async advance(records, generation) {
    const next = records.at(-1).seq + 1
    const stored = await this.serial(async () => {
      if (generation === this.generation) await writeForwardPosition(next)
    })
    if (generation !== this.generation) return
    if (!stored) this.retry(null)
    else {
      this.failures = 0
      if (records.length === AUDIT_BATCH_MAX) this.schedule(0)
    }
  }

  retry(afterMs) {
    const backoff = afterMs ?? FIRST_RETRY_MS * 2 ** this.failures
    this.failures += 1
    this.schedule(jitter(Math.min(backoff, MAX_RETRY_MS)))
  }

  // Position reads and writes in order, so a clear never lands under a later start. Resolves to
  // whether the task succeeded; a failure is logged and never thrown.
  serial(task) {
    this.positions = this.positions.then(task).then(() => true, (err) => {
      this.log.warn('forwarding position not stored:', err?.message)
      return false
    })
    return this.positions
  }
}
