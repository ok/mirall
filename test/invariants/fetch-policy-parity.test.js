import test from 'brittle'
import { readFileSync, readdirSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (p) => readFileSync(path.resolve(here, '../../src', p), 'utf8')

const ENGINE = 'shared/transfer/overlay/overlay-download.js'
// A rule the engine must not re-implement must not be re-implemented in the modules it was split
// across either: scanning only the residue would pass while a private copy grew next door.
const ENGINE_ALL = [
  ENGINE,
  'shared/transfer/overlay/stall-retry.js',
  'shared/transfer/overlay/download-start.js',
  'shared/transfer/overlay/fetch-settle.js',
  'shared/transfer/overlay/reconcile-scan.js',
  'shared/transfer/overlay/download-faults.js',
  'shared/transfer/overlay/settle-verdict.js',
].map((f) => read(f)).join('\n')
// The mirror is two files: the pass decides WHETHER to fetch, the fetch decides HOW and judges
// what came back. A parity rule belongs to whichever half actually applies it.
const MIRROR_PASS = 'shared/folders/mirror-pass.js'
const MIRROR = 'shared/folders/mirror-fetch.js'
const CHANNEL = 'shared/transfer/overlay/overlay-channel.js'

// Two producers move bytes through one overlay: the download engine and the foreign-folder mirror.
// A failure rule that holds for one has to hold for the other, and nothing else can notice when
// they drift — to the compiler they are unrelated objects, which is the same trap overlay-channel.js
// was built to close for the two channels one level down.
//
// Source-scanned rather than imported: both modules pull in bare-*, so a Node runner cannot load
// them. Same technique and same rationale as preview-shape-parity.test.js.

test('both producers gate a fetch on reachability', (t) => {
  t.ok(/ownerOnline\(job\)/.test(read(ENGINE)), 'the engine gates on the owner')
  // Anchored on the call, not the declaration: /mayFetch\(mount\)/ alone matches
  // `function mayFetch(mount) {`, so both call sites could be deleted and this still passed.
  t.ok(/const canFetch = mayFetch\(mount\)/.test(read(MIRROR_PASS)), 'the mirror gates its walk')
  t.ok(/if \(!mayFetch\(mount\)\)/.test(read(MIRROR_PASS)), 'and its tick')
})

// Deliberately one-sided. The two look like the same question and are not: the mirror asks whether a
// chunk scheduler ever ran (onEnd fired), the engine asks whether the overlay engine attached a cause code.
// An earlier draft of this file demanded both use classifyMiss, and forcing the engine onto it
// inverted its retry branch — the engine suite caught it. The shared rule owns the mirror's fact
// only; the engine's stays its own.
test('the mirror classifies a miss through the shared rule', (t) => {
  t.ok(/classifyMiss\(/.test(read(MIRROR)), 'the mirror uses the shared classifier')
  t.absent(/function classifyMirrorMiss/.test(read(MIRROR)), 'and keeps no private copy')
})

test('one terminal-fault set, read by every producer that judges a fault', (t) => {
  for (const f of [ENGINE, MIRROR, CHANNEL]) {
    t.ok(/isTerminalFault\(/.test(read(f)), `${f} consults the shared set`)
  }
  t.absent(/SUPPRESSED_CODES\s*=/.test(ENGINE_ALL), 'the engine keeps no private set')
  t.absent(/USER_FACING_ERRORS\s*=/.test(read(CHANNEL)), 'the channel keeps no private set')
})

test('both producers reach the overlay engine through the shared instrumentation', (t) => {
  for (const [label, src] of [['the engine', ENGINE_ALL], [MIRROR, read(MIRROR)]]) {
    t.absent(/makeFetchDiag\(/.test(src), `${label} does not build its own diag`)
    t.absent(/makeProgressTicker\(/.test(src), `${label} does not build its own ticker`)
  }
})

test('both producers refuse a fetch whose destination is gone', (t) => {
  // Anchored on the call, not the declaration: the folder is asked through the per-job probe the
  // engine root builds, and the pure rule in download-faults.js is what asks it first.
  t.ok(/dirExists: \(\) =>[^\n]*dirExists\(dir\)/.test(read(ENGINE)), 'the engine probes the download folder')
  t.ok(/if \(!dest\.dirExists\(\)\) return CODES\.TRANSFER_DEST_UNAVAILABLE/.test(ENGINE_ALL), 'and refuses on a gone folder')
  // Not /mountRootAvailable\(/: that matches two pre-existing calls in the auto-pause probes, so
  // the preflight could be deleted without failing. The preflight lives in mountCanTake.
  t.ok(/probe\.rootAvailable\(\)/.test(read(MIRROR)), 'the mirror preflights its mount root')
})

test('both producers preflight free space through one rule', (t) => {
  for (const [label, src] of [['the engine', ENGINE_ALL], [MIRROR, read(MIRROR)]]) {
    t.ok(/shortfall\(\{/.test(src), `${label} asks the shared capacity rule`)
    t.ok(/allocatedBytes/.test(src), `${label} credits what a resumed partial already took`)
  }
  t.absent(/FREE_SPACE_HEADROOM\s*=/.test(ENGINE_ALL), 'the headroom is declared once, not here')
})

// One bracket, so a gate rule lands once. A structural fact, scanned with comments stripped so a
// commented-out call cannot satisfy it: what the bracket guarantees is pinned by
// test/unit/gated-fetch and by both producers' suites.
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const BRACKET = 'shared/transfer/overlay/fetch-run.js'

test('every producer holds its fetch slot through the one bracket', (t) => {
  t.ok(/acquireFetchSlot\(\{ size, express, owner, onQueued \}\)/.test(code(read(BRACKET))), 'the bracket takes the slot')
  t.ok(/return runGatedFetch\(\{/.test(code(read('shared/transfer/overlay/fetch-settle.js'))), 'the engine fetches through it')
  t.ok(/return \(\) => runGatedFetch\(\{/.test(code(read(MIRROR))), 'the mirror fetches through it')
  const srcRoot = path.resolve(here, '../../src')
  const takers = readdirSync(srcRoot, { recursive: true })
    .map((f) => f.split(path.sep).join('/'))
    .filter((f) => /\.(js|mjs|cjs|ts|tsx)$/.test(f) && f !== BRACKET)
    .filter((f) => /acquire(FetchSlot|Ask)\(/.test(code(read(f))))
  t.alike(takers, [], 'no other module takes a slot, or the right to ask a holder')
})

// One vendor call, so both producers ask the overlay the same way and get the same { res, err,
// attempted, diag } back. Outside the vendor itself, only that call and the engine's default
// vendor, fetchContentToFile (handed to it as `fetchImpl`), ask the overlay at all, once each.
const ENGINE_FETCH = 'shared/transfer/overlay/fetch-settle.js'
const VENDOR_ITSELF = 'shared/transfer/overlay/engine/'
const asks = (src) => (src.match(/\.fetchFile\(/g) || []).length

test('every producer asks the vendor through the one call', (t) => {
  const bracket = code(read(BRACKET))
  t.ok(/await vendor\.fetchFile\(contentHash, \{/.test(bracket), 'the one call asks the vendor')
  t.is(asks(bracket), 1, 'once')
  for (const [label, f] of [['the engine', ENGINE_FETCH], ['the mirror', MIRROR]]) {
    const src = code(read(f))
    t.ok(/import \{[^}]*\bcallVendor\b[^}]*\} from '[^']*\/fetch-run\.js'/.test(src), `${label} imports the one call`)
    t.ok(/= await callVendor\(/.test(src), `${label} makes it`)
    t.is(asks(src), 0, `${label} does not ask the overlay itself`)
  }
  t.absent(/fetchImpl\(/.test(code(read(ENGINE_FETCH))), 'the engine hands its fetch to the call rather than calling it')

  const engine = code(read(ENGINE))
  const start = engine.indexOf('export async function fetchContentToFile(')
  t.ok(start >= 0, 'the engine\'s default vendor is where this scan looks')
  const end = engine.indexOf('\n}\n', start)
  t.ok(end > start, 'and its end is found')
  t.is(asks(engine), 1, 'the engine root asks the overlay once')
  t.is(asks(engine.slice(start, end)), 1, 'and that one ask is the default vendor\'s')

  const srcRoot = path.resolve(here, '../../src')
  const askers = readdirSync(srcRoot, { recursive: true })
    .map((f) => f.split(path.sep).join('/'))
    .filter((f) => /\.(js|mjs|cjs|ts|tsx)$/.test(f) && !f.startsWith(VENDOR_ITSELF))
    .filter((f) => asks(code(read(f))) > 0)
    .sort()
  t.alike(askers, [ENGINE, BRACKET].sort(), 'no other module asks the overlay')
})

// One edge, one dispatcher. The offline fix left two hooks fired back to back for the same event
// because there was no shared one to join; that is the shape this forbids.
test('the peer-online edge has one dispatcher, not one hook per producer', (t) => {
  const src = read('shared/network/handshake-apply.js')
  t.absent(/peerOnlineHook\?\.\(/.test(src), 'no per-producer hook call')
  t.ok(/for \(const fn of peerOnlineHooks\)/.test(src), 'a single subscriber loop')
})

// The layering rule from testing.md: a policy module must stay Node-loadable, or the unit tests
// above it silently belong to a different runner.
for (const f of [
  'shared/transfer/overlay/fetch-policy.js',
  'shared/transfer/free-space.js',
  'shared/folders/mirror-policy.js',
  'shared/transfer/overlay/fetch-run.js',
]) {
  test(`${f} imports no bare-* module`, (t) => {
    t.absent(/from '(bare-[a-z]+)'/.test(read(f)), 'stays unit-testable under Node')
  })
}
