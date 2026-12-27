/* global document, window */
import { toWindowTree } from './chromium-tree.mjs'

// agent-desktop's commands, answered by the page itself over the debugger session the main-process
// channel holds: one message instead of one process per command. A ref is the element's backend node
// id, which stays valid for as long as the element exists.

const AIM_TIMEOUT_MS = 1500
const failure = (code, message) => Object.assign(new Error(`chromium driver ${code}: ${message}`), { code })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// The functions below run in the page with the target element as `this`. They are sent as source, so
// they close over nothing.

// Wait until the element is enabled, holds still for a frame and is what a pointer would hit at its
// centre (or at its label's, for a visually hidden input), and answer that point.
async function aim(timeout) {
  const deadline = performance.now() + timeout
  const spots = [this, ...(this.labels ?? [])]
  const hits = (el) => el && spots.some((s) => s.contains(el))
  const boxOf = (el) => { const b = el.getBoundingClientRect(); return [b.x, b.y, b.width, b.height] }
  let last = ''
  let block = 'nearest'
  let why = 'is moving'
  while (performance.now() < deadline) {
    if (!this.isConnected) return { why: 'left the page', gone: true }
    spots[0].scrollIntoView({ block, behavior: 'instant' })
    const boxes = spots.map(boxOf)
    const still = String(boxes) === last
    last = String(boxes)
    if (this.disabled || this.getAttribute('aria-disabled') === 'true') why = 'is disabled'
    else if (still) {
      for (const [x, y, width, height] of boxes) {
        const point = { x: x + width / 2, y: y + height / 2 }
        if (hits(document.elementFromPoint(point.x, point.y))) return point
      }
      why = 'is covered'
      block = 'center'
    }
    await new Promise((r) => setTimeout(r, 16))
  }
  return { why }
}

function watchPress() {
  const spots = [this, ...(this.labels ?? [])]
  const seen = { pointerdown: false, click: false }
  const note = (e) => { if (e.composedPath().some((el) => spots.includes(el))) seen[e.type] = true }
  window.addEventListener('pointerdown', note, true)
  window.addEventListener('click', note, true)
  window.__fePress = { seen, stop: () => { window.removeEventListener('pointerdown', note, true); window.removeEventListener('click', note, true) } }
}

// A trigger that opens on pointer down puts its menu under the pointer, so its click lands elsewhere.
function pressLanded() {
  const { seen, stop } = window.__fePress
  stop()
  return seen.pointerdown && (seen.click || this.getAttribute('aria-expanded') === 'true')
}

function selectContent() {
  this.focus()
  this.select?.()
}

function clearSelection() {
  document.execCommand('delete')
}

function readValue() {
  return this.value ?? this.textContent
}

// Where the element comes to rest, or where it is once `timeout` has passed.
async function settledBounds(timeout) {
  const deadline = performance.now() + timeout
  const read = () => { const { x, y, width, height } = this.getBoundingClientRect(); return { x, y, width, height } }
  let bounds = read()
  while (performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50))
    const next = read()
    if (Object.keys(next).every((k) => next[k] === bounds[k])) break
    bounds = next
  }
  return bounds
}

function readChecked() {
  if (typeof this.checked === 'boolean') return this.checked
  return ['aria-checked', 'aria-pressed', 'aria-selected'].some((a) => this.getAttribute(a) === 'true')
}

function readEnabled() {
  return !this.disabled && this.getAttribute('aria-disabled') !== 'true'
}

const flag = (args, name) => args[args.indexOf(name) + 1]

// `channel` answers the instance's current MainChannel, which a relaunch replaces.
export function chromiumDriver(channel) {
  const send = (method, params) => {
    const main = channel()
    if (!main) throw failure('NOT_RUNNING', 'the instance is not running')
    return main.page(method, params)
  }

  async function onElement(ref, fn, ...args) {
    let result
    try {
      const { object } = await send('DOM.resolveNode', { backendNodeId: Number(ref) })
      result = await send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: fn.toString(),
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
        awaitPromise: true,
      })
    } catch (e) {
      throw failure('STALE_REF', e.message)
    }
    if (result.exceptionDetails) {
      throw failure('ACTION_FAILED', result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    }
    return result.result.value
  }

  const commands = {
    async snapshot(args) {
      const { nodes } = await send('Accessibility.getFullAXTree', {})
      return { tree: toWindowTree(nodes, { interactive: args.includes('-i') }) }
    },

    async click([ref]) {
      const point = await onElement(ref, aim, AIM_TIMEOUT_MS)
      if (point.why) throw failure(point.gone ? 'STALE_REF' : 'ACTION_FAILED', `the target ${point.why}`)
      await onElement(ref, watchPress)
      const event = { ...point, button: 'left', clickCount: 1 }
      await send('Input.dispatchMouseEvent', { ...point, type: 'mouseMoved' })
      await send('Input.dispatchMouseEvent', { ...event, type: 'mousePressed' })
      await send('Input.dispatchMouseEvent', { ...event, type: 'mouseReleased' })
      if (!(await onElement(ref, pressLanded))) throw failure('ACTION_FAILED', 'the click did not reach the target')
      return {}
    },

    async 'set-value'([ref, text]) {
      await onElement(ref, selectContent)
      if (text) await send('Input.insertText', { text })
      else await onElement(ref, clearSelection)
      return {}
    },

    async get(args) {
      const [ref] = args
      const property = flag(args, '--property')
      if (property === 'value') return { value: await onElement(ref, readValue) }
      if (property !== 'bounds') throw failure('INVALID_ARGS', `get ${property}`)
      const bounds = await onElement(ref, settledBounds, AIM_TIMEOUT_MS)
      const origin = await channel().eval('globalThis.__fe.contentOrigin()')
      return { value: { ...bounds, x: bounds.x + origin.x, y: bounds.y + origin.y } }
    },

    async is(args) {
      if (flag(args, '--property') !== 'checked') throw failure('INVALID_ARGS', args.join(' '))
      return { value: await onElement(args[0], readChecked) }
    },

    async wait(args) {
      if (flag(args, '--predicate') !== 'enabled') throw failure('INVALID_ARGS', args.join(' '))
      const deadline = Date.now() + Number(flag(args, '--timeout'))
      while (Date.now() < deadline) {
        if (await onElement(flag(args, '--element'), readEnabled)) return {}
        await sleep(30)
      }
      throw failure('TIMEOUT', 'the element stayed disabled')
    },
  }

  return async ([name, ...args], { allowError = false } = {}) => {
    try {
      if (!commands[name]) throw failure('INVALID_ARGS', `no command "${name}"`)
      return { ok: true, data: await commands[name](args) }
    } catch (e) {
      if (!allowError) throw e
      return { ok: false, error: { code: e.code, message: e.message } }
    }
  }
}
