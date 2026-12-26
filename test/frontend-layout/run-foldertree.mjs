// Folder-list row test (LOCAL/dev-machine only — spawns a real Electron GUI process). Mounts the
// real useFolderListing and <FolderTree> over a folder of well over a thousand rows and asserts
// that a render which changed nothing asks for the rows in view only
// (REGRESSION (FIX-TREE-ROWS: every progress frame and scroll step walked the whole folder)), and
// that no commit draws a row under another row's key while rows come, go, move and are read.
//
//   node test/frontend-layout/run-foldertree.mjs            (builds, then runs)
//   node test/frontend-layout/run-foldertree.mjs --no-build (reuse existing bundle)
import { runHarness } from './run-harness.mjs'

const out = await runHarness({ html: 'harness-foldertree.html', width: 1280, height: 900, deadlineMs: 120000, focus: true })

console.log('\n──────── Folder list rows ────────')
console.log(`rows asked for per render: ${out.idle} idle, ${out.scrolling} scrolling, with ${out.drawn} drawn of ${out.rows} → ${out.bounded ? 'the view' : 'THE WHOLE FOLDER'}`)
console.log(`rows under another key   : ${out.misnamed.length} over ${out.commits} commits`)
for (const line of out.misnamed.slice(0, 10)) console.log(`  ${line}`)
console.log(`rows out of place        : ${out.wrong.length}`)
for (const line of out.wrong.slice(0, 20)) console.log(`  ${line}`)
console.log(`\n${out.pass ? 'ok  ' : 'FAIL'} a render asks for the rows in view, and every row keeps its own key, height, focus and selection`)
process.exit(out.pass ? 0 : 1)
