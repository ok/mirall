// Owner-role first-paint harness (LOCAL/dev-machine only — spawns a real Electron GUI process).
// Mounts the real <SpaceScreen> with the roles answer held back, and asserts the owner's row is never
// drawn without its role.
//
//   node test/frontend-layout/run-ownerrole.mjs            (builds, then runs)
//   node test/frontend-layout/run-ownerrole.mjs --no-build (reuse existing bundle)
import { runHarness } from './run-harness.mjs'

const out = await runHarness({ html: 'harness-ownerrole.html', height: 1200 })

console.log('\n──────── owner role on first paint harness ────────')
console.log(`frames with the owner's row : ${out.framesWithOwnerRow}`)
console.log(`of them without the role    : ${out.framesWithoutRole}`)
console.log(`owner's line at the end     : ${out.finalLine}`)
if (out.error) console.log(`error                       : ${out.error}`)

const pass = out.pass === true
console.log(`\n${pass ? 'ok  ' : 'FAIL'} the owner's row is never drawn without its role`)
process.exit(pass ? 0 : 1)
