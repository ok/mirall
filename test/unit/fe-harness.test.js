import test from 'brittle'
import { agentArgs, isRetryable, ACTION_TIMEOUT_MS } from '../frontend/agent.mjs'
import { agentDesktopTooOld, MIN_AGENT_DESKTOP } from '../frontend/preflight.mjs'
import { findNode } from '../frontend/tree.mjs'
import { PROBE_DESCRIPTION, PROBE_NAME, readsDescription } from '../frontend/description-probe.mjs'
import { inspectorUrl, parseCombo, acceleratorMatches, keyEvents } from '../frontend/main-channel.mjs'

// The frontend AX suite itself is local-only (CI can't drive the AX tree), but
// these two pure helpers gate the agent-desktop upgrade and can run in CI. They
// encode the breaking changes the bumps required: global-flag hoisting
// (--session/--headed precede the subcommand), the per-action auto-wait budget
// 0.5.0 added, and the version floor.

test('agentArgs hoists --session ahead of the subcommand', (t) => {
  t.alike(
    agentArgs(['snapshot', '--window-id', 'w-1', '--max-depth', '40'], { session: 'mirall-owner' }),
    ['--session', 'mirall-owner', 'snapshot', '--window-id', 'w-1', '--max-depth', '40'],
  )
})

test('agentArgs adds --headed for cursor commands (session then headed then args)', (t) => {
  t.alike(
    agentArgs(['hover', '@e1'], { session: 'mirall-peer', headed: true }),
    ['--session', 'mirall-peer', '--headed', 'hover', '@e1', '--timeout-ms', ACTION_TIMEOUT_MS],
  )
})

test('agentArgs is a no-op when no globals are requested', (t) => {
  t.alike(agentArgs(['list-windows']), ['list-windows'])
  t.alike(agentArgs(['press', 'return'], {}), ['press', 'return'])
})

test('agentArgs supports --headed without a session', (t) => {
  t.alike(agentArgs(['mouse-move', '--xy', '5,5'], { headed: true }), ['--headed', 'mouse-move', '--xy', '5,5'])
})

// 0.5.0+ auto-waits for ref resolution and actionability on every ref action, a
// budget that runs BEFORE the activation chain. Left at its 5s default it stacks
// with the chain and with withRetry's re-snapshots, so the harness caps it.
test('agentArgs caps the auto-wait budget on ref actions', (t) => {
  for (const cmd of ['click', 'type', 'focus', 'set-value', 'scroll', 'hover', 'toggle', 'select']) {
    t.alike(agentArgs([cmd, '@e1']), [cmd, '@e1', '--timeout-ms', ACTION_TIMEOUT_MS], cmd)
  }
})

test('agentArgs leaves a caller-supplied --timeout-ms alone', (t) => {
  t.alike(agentArgs(['click', '@e1', '--timeout-ms', '9000']), ['click', '@e1', '--timeout-ms', '9000'])
})

test('agentArgs adds no auto-wait budget to subcommands that reject the flag', (t) => {
  for (const argv of [['snapshot'], ['list-windows'], ['press', 'return'], ['mouse-move', '--xy', '5,5'], ['screenshot']]) {
    t.alike(agentArgs(argv), argv, argv[0])
  }
})

const adError = (code, details) => ({ code, raw: { ok: false, error: { code, details } } })

test('isRetryable retries a target that was not actionable yet', (t) => {
  t.is(isRetryable(adError('TIMEOUT', { kind: 'actionability_timeout', timeout_ms: 1500 })), true)
  t.is(isRetryable(adError('STALE_REF')), true)
})

test('isRetryable leaves a timeout that may have delivered the action fatal', (t) => {
  t.is(isRetryable(adError('TIMEOUT')), false)
  t.is(isRetryable(adError('TIMEOUT', { kind: 'resolution_identity_unknown' })), false)
  t.is(isRetryable(adError('INVALID_ARGS')), false)
  t.is(isRetryable(new Error('non-JSON')), false)
})

test('agentDesktopTooOld rejects everything below the floor', (t) => {
  for (const v of ['0.1.14', '0.2.0', '0.2.3', '0.3.0', '0.4.4', '0.7.9', '0.8.0', '0.8.5']) t.is(agentDesktopTooOld(v), true, v)
})

test('agentDesktopTooOld accepts 0.9.0 and newer', (t) => {
  for (const v of ['0.9.0', '0.9.4', '0.10.0', '1.0.0', '1.3.1']) t.is(agentDesktopTooOld(v), false, v)
})

test('agentDesktopTooOld treats unparseable versions as too old', (t) => {
  for (const v of ['', 'latest', undefined, null]) t.is(agentDesktopTooOld(v), true, String(v))
})

test('the declared floor passes its own gate', (t) => {
  t.is(agentDesktopTooOld(MIN_AGENT_DESKTOP), false)
})

// 0.8.x keeps statictext in the interactive lens AND gives it a ref, so a
// `<label for>` surfaces as a ref'd statictext carrying the same accessible name as
// the control it labels — and wins any name-only match on document order. These pin
// the `actionable` lens that keeps ref resolution off the label.
const labelledField = {
  role: 'window',
  children: [
    { role: 'statictext', name: 'Space name', ref_id: 'e1', value: 'Space name' },
    { role: 'textfield', name: 'Space name', ref_id: 'e2', value: '' },
  ],
}

test('actionable ref resolution skips a statictext sharing the control name', (t) => {
  const hit = findNode(labelledField, { name: 'Space name', actionable: true })
  t.is(hit.role, 'textfield')
  t.is(hit.ref, 'e2', 'the field, not the label that precedes it')
})

test('assertions still see statictext — the asymmetry is deliberate', (t) => {
  const hit = findNode(labelledField, { name: 'Space name' })
  t.is(hit.role, 'statictext', 'visible text lives here, so reads must not skip it')
})

test('actionable does not change matching when no statictext competes', (t) => {
  const tree = { role: 'window', children: [{ role: 'button', name: 'Create', ref_id: 'e7' }] }
  t.is(findNode(tree, { name: 'Create', actionable: true }).ref, 'e7')
})

// The false PASS isDisabled() used to return: a statictext never carries `disabled`,
// so resolving to the label reported an actually-disabled control as enabled.
test('actionable resolves to the control that carries the disabled state', (t) => {
  const tree = {
    role: 'window',
    children: [
      { role: 'statictext', name: 'Create', ref_id: 'e3', value: 'Create' },
      { role: 'button', name: 'Create', ref_id: 'e4', states: ['disabled'] },
    ],
  }
  t.ok(findNode(tree, { name: 'Create', actionable: true }).states.includes('disabled'))
  t.absent(findNode(tree, { name: 'Create' }).states.includes('disabled'), 'the label looks enabled')
})

// Background mode drives each instance's main process over its Node inspector; the URL comes from
// the line Node prints on stderr, which lands in the instance log among the app's own output.
test('inspectorUrl finds the websocket URL in an instance log', (t) => {
  const log = '[boot] storage /x\nDebugger listening on ws://127.0.0.1:61492/ace308cf-a7c8\nFor help, see: https://nodejs.org\n'
  t.is(inspectorUrl(log), 'ws://127.0.0.1:61492/ace308cf-a7c8')
  t.is(inspectorUrl('[boot] no inspector here'), null)
})

test('parseCombo maps a harness combo to Electron input-event names', (t) => {
  t.alike(parseCombo('cmd+shift+u'), { key: 'U', modifiers: ['meta', 'shift'] })
  t.alike(parseCombo('Escape'), { key: 'Escape', modifiers: [] })
  t.alike(parseCombo('return'), { key: 'Return', modifiers: [] })
  t.alike(parseCombo('cmd+return'), { key: 'Return', modifiers: ['meta'] })
  t.alike(parseCombo('z'), { key: 'Z', modifiers: [] })
  t.alike(parseCombo('cmd++'), { key: 'Plus', modifiers: ['meta'] })
  t.alike(parseCombo('arrowleft'), { key: 'Left', modifiers: [] })
})

test('parseCombo rejects a key or modifier it cannot deliver', (t) => {
  t.exception(() => parseCombo('hyper+k'), /unknown modifier/)
  t.exception(() => parseCombo('cmd+f13'), /unknown key/)
})

// The app's menu accelerators (src/main/menu.js) are matched the way macOS matches a key equivalent,
// so ⌘U clicks "Add Files…" exactly when a real keystroke would.
test('acceleratorMatches pairs a combo with the menu accelerator macOS would fire', (t) => {
  t.ok(acceleratorMatches('CmdOrCtrl+U', parseCombo('cmd+u')))
  t.ok(acceleratorMatches('CmdOrCtrl+Shift+U', parseCombo('cmd+shift+u')))
  t.ok(acceleratorMatches('Cmd+Shift+H', parseCombo('cmd+shift+h')))
  t.ok(acceleratorMatches('CmdOrCtrl+K', parseCombo('cmd+k')))
  t.ok(acceleratorMatches('CmdOrCtrl+Left', parseCombo('cmd+left')))
  t.ok(acceleratorMatches('CmdOrCtrl+Plus', parseCombo('cmd++')))
  t.absent(acceleratorMatches('CmdOrCtrl+Shift+U', parseCombo('cmd+u')), 'extra modifier')
  t.absent(acceleratorMatches('CmdOrCtrl+U', parseCombo('cmd+shift+u')), 'missing modifier')
  t.absent(acceleratorMatches('CmdOrCtrl+K', parseCombo('k')), 'a bare key is never a menu chord')
})

test('keyEvents types a character only when no command modifier is held', (t) => {
  t.alike(keyEvents(parseCombo('z')).map((e) => [e.type, e.keyCode]), [['keyDown', 'Z'], ['char', 'z'], ['keyUp', 'Z']])
  t.alike(keyEvents(parseCombo('cmd+f')).map((e) => e.type), ['keyDown', 'keyUp'])
  t.alike(keyEvents(parseCombo('escape')).map((e) => e.type), ['keyDown', 'keyUp'])
})

// A focused button activates on the keypress Return/Space produce, not on keyDown — without the
// char event, Enter on a confirm dialog resting on Cancel does nothing.
test('keyEvents gives Return and Space their char event', (t) => {
  t.alike(keyEvents(parseCombo('return')).map((e) => [e.type, e.keyCode]), [['keyDown', 'Return'], ['char', '\r'], ['keyUp', 'Return']])
  t.alike(keyEvents(parseCombo('space'))[1], { type: 'char', keyCode: ' ', modifiers: [] })
  t.alike(keyEvents(parseCombo('cmd+return')).map((e) => e.type), ['keyDown', 'keyUp'])
})

const probeTree = (button) => ({ role: 'window', name: 'Mirall harness check', children: button ? [{ role: 'button', ...button }] : [] })

test('readsDescription tells an unread description from a button that is not there yet', (t) => {
  t.is(readsDescription(probeTree({ name: PROBE_NAME, description: PROBE_DESCRIPTION })), true)
  t.is(readsDescription(probeTree({ name: PROBE_NAME })), false)
  t.is(readsDescription(probeTree(null)), null)
})
