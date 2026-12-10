// REGRESSION (FIX-804: Close on a folder wizard's preview went back a step) — LOCAL/dev only,
// spawns a real Electron GUI process. Walks the real <AddFolderShareModal> to its preview and
// asserts Close and Escape close the dialog there, while Cancel steps back and keeps it open.
//
//   node test/frontend-layout/run-previewclose.mjs            (builds, then runs)
//   node test/frontend-layout/run-previewclose.mjs --no-build (reuse existing bundle)
import { runHarness } from './run-harness.mjs'

const out = await runHarness({ html: 'harness-previewclose.html', height: 700 })

console.log('\n──────── folder-wizard preview close harness ────────')
console.log(`Close closes the dialog  : ${out.closeClosed} (must be true)`)
console.log(`Close keeps its name     : ${out.closeNamed} (must be true)`)
console.log(`Escape closes the dialog : ${out.escapeClosed} (must be true)`)
console.log(`Cancel steps back        : ${out.cancelWentBack} (must be true)`)
console.log(`Cancel keeps it open     : ${out.cancelKeptOpen} (must be true)`)

const pass = out.pass === true
console.log(`\n${pass ? 'ok  ' : 'FAIL'} Close leaves the wizard from its preview; Cancel is the step back`)
process.exit(pass ? 0 : 1)
