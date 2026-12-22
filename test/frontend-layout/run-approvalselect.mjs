// Join-request selection test (LOCAL/dev-machine only — spawns a real Electron GUI process).
//
//   node test/frontend-layout/run-approvalselect.mjs [--no-build]
import { runHarness } from './run-harness.mjs'

const out = await runHarness({ html: 'harness-approvalselect.html', height: 900 })

console.log('\n──────── Join request selection harness ────────')
console.log(`the count follows the list    : ${out.countsListed}`)
console.log(`a denied request stays denied : ${out.deniedStaysOut}`)
console.log(`a reopened dialog is unticked : ${out.startsUnticked}`)
console.log(out.pass ? '\nok   only listed requests are approved' : '\nFAIL a request no longer listed or ticked here was approved')
process.exit(out.pass === true ? 0 : 1)
