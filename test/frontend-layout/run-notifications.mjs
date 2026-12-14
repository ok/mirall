// LOCAL/dev only, spawns a real Electron GUI process. Drives the real notification dispatcher with
// the OS notification captured: a finished download's body by how long it took, and the alerts the
// join-requests switch turns off.
//
//   node test/frontend-layout/run-notifications.mjs            (builds, then runs)
//   node test/frontend-layout/run-notifications.mjs --no-build (reuse existing bundle)
import { runHarness } from './run-harness.mjs'

const out = await runHarness({ html: 'harness-notifications.html', height: 400 })

console.log('\n──────── notification dispatcher harness ────────')
for (const [name, body] of Object.entries(out.bodies)) console.log(`completed ${name.padEnd(8)}: ${body}`)
console.log(`join requests off : ${out.membershipShown.off.join(', ') || '(none)'}`)
console.log(`join requests on  : ${out.membershipShown.on.join(', ') || '(none)'}`)
for (const [check, ok] of Object.entries(out.checks)) console.log(`${ok ? 'ok  ' : 'FAIL'} ${check}`)

const pass = out.pass === true
console.log(`\n${pass ? 'ok  ' : 'FAIL'} the dispatcher's completion bodies and join-request switch hold`)
process.exit(pass ? 0 : 1)
