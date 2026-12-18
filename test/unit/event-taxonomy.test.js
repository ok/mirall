import test from 'brittle'
import { readFileSync, readdirSync, statSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { scopeForEvent } from '../../src/shared/core/ipc.js'
import { EVENT_NAMES } from '../../src/shared/contract/events.js'
import { emitSites } from '../helpers/emit-sites.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.join(here, '..', '..', 'src')

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(js|ts|tsx)$/.test(name)) out.push(p)
  }
  return out
}

// Every worker->renderer event declares its EDA bucket here. Adding an event:* without classifying
// it fails this guard — the tripwire against re-growing an off-channel status event.
//   poke       — thin hint auto-fanned into event:reconcile by POKE_SCOPE (level-triggered)
//   decoration — high-frequency progress, holds no status
//   awareness  — ephemeral cross-peer soft-state (re-announce + TTL)
//   signal     — one-shot lifecycle / notification (durably backstopped or cosmetic)
//   snapshot   — bootstrap
const TAXONOMY = {
  'event:reconcile': 'poke',
  'event:files-updated': 'poke',
  'event:shares-updated': 'poke',
  'event:share-files-updated': 'poke',
  'event:members-updated': 'poke',
  'event:mirrors-updated': 'poke',
  'event:member-left': 'poke',
  'event:member-avatar-updated': 'poke',
  'event:member-join-request': 'poke',
  'event:join-requests-updated': 'poke',
  'event:foreign-folder-mount-status': 'poke',
  'event:owned-folder-mount-status': 'poke',
  'event:audit-updated': 'poke',
  'event:storage-updated': 'poke',
  'event:restore-updated': 'poke',
  'event:twin-updated': 'poke',
  'event:recipients-updated': 'poke',
  'event:transfers-updated': 'poke',
  'event:decoration': 'decoration',
  'event:owned-folder-index-progress': 'decoration',
  'event:share-index-progress': 'decoration',
  'event:transfer-rate': 'decoration',
  'event:awareness': 'awareness',
  'event:member-joined': 'signal',
  // Cosmetic: a desktop notification. The rows it announces are durable in the activity log.
  'event:activity': 'signal',
  'event:membership-granted': 'signal',
  'event:membership-denied': 'signal',
  // The roster change itself rides event:members-updated; this names who removed whom, for a toast.
  'event:member-removed': 'signal',
  // The roles themselves ride event:members-updated; this names who changed whose, for a toast.
  'event:member-role-changed': 'signal',
  // Backstopped by spaces:removed, which holds the notice until it was seen.
  'event:membership-removed': 'signal',
  'event:membership-creator-divergence': 'signal',
  'event:owned-folder-scan-completed': 'signal',
  'event:transfer-complete': 'signal',
  'event:transfer-error': 'signal',
  'event:transfer-paused': 'signal',
  'event:transfer-superseded': 'signal',
  'event:transfer-removed': 'signal',
  'event:network-status': 'signal',
  // App-global, like network-status: there is no space/share axis for the hint bus to fan on, and
  // it is durably backstopped by the downloads:roots-status request the renderer makes on mount.
  'event:download-roots-status': 'signal',
  'event:profile-needed': 'signal',
  'event:worker-ready': 'signal',
  'event:owned-folder-preview-progress': 'signal',
  'event:foreign-folder-preview-progress': 'signal',
  'event:file-check-progress': 'signal',
  'event:download-batch-progress': 'signal',
  'event:state': 'snapshot',
}

// The two artifacts describe the same vocabulary from two angles — the contract says what exists,
// the taxonomy says which channel it belongs to — and nothing related them, so they had already
// drifted by one name (event:reconcile was classified here and missing from the contract) for as
// long as the contract's own header claimed this test enforced it.
test('the taxonomy and the contract declare the same events', (t) => {
  t.alike(Object.keys(TAXONOMY).sort(), [...EVENT_NAMES].sort(), 'every declared event is classified and vice versa')
})

test('every emitted worker event is classified in the EDA taxonomy', (t) => {
  const emitted = new Set()
  const re = /emit\(\s*['"`](event:[a-z-]+)/g
  for (const file of walk(SRC)) {
    if (!/[\\/](worker|shared|main)[\\/]/.test(file)) continue
    const src = readFileSync(file, 'utf8')
    for (let m; (m = re.exec(src));) emitted.add(m[1])
  }
  t.ok(emitted.size > 10, 'found the emitted events')
  for (const e of emitted) t.ok(TAXONOMY[e], `${e} is classified in the EDA taxonomy`)
})

test('every poke event fans a reconcile hint via POKE_SCOPE (no poke without a fan-out)', (t) => {
  for (const [event, bucket] of Object.entries(TAXONOMY)) {
    if (bucket !== 'poke' || event === 'event:reconcile') continue
    t.ok(scopeForEvent(event, { spaceId: 'S', shareId: 'X' }) !== null, `${event} maps to a reconcile scope`)
  }
})

test('no non-poke event accidentally fans a reconcile hint', (t) => {
  for (const [event, bucket] of Object.entries(TAXONOMY)) {
    if (bucket === 'poke') continue
    t.is(scopeForEvent(event, { spaceId: 'S', shareId: 'X' }), null, `${event} does not fan a reconcile hint`)
  }
})

// event:files-updated re-derives every listing in the space, so only a transition that moves every
// listing may emit it; a poke about one listing (loose or folder) names its share on
// event:share-files-updated. A new file here is a reviewed decision, not a drive-by.
// Listed by directory, so the paths do not read as imports to the network-module invariants.
const SPACE_WIDE_LISTING_EMITTERS = Object.entries({
  'shared/network': ['convergence-tick', 'deferred-admission', 'handshake-apply', 'leave-protocol', 'presence-broadcast'],
  'worker/ipc': ['membership'],
}).flatMap(([dir, names]) => names.map((name) => `${dir}/${name}.js`)).sort()

test('only space-wide transitions emit event:files-updated', (t) => {
  const emitters = walk(SRC)
    .filter((file) => emitSites(readFileSync(file, 'utf8'), file).has('event:files-updated'))
    .map((file) => path.relative(SRC, file).split(path.sep).join('/'))
    .sort()
  t.alike(emitters, SPACE_WIDE_LISTING_EMITTERS,
    'a listing-specific poke names its share on event:share-files-updated; files-updated re-derives every listing in the space')
})

// emitSites resolves only a static first argument to a call named `emit`, so an emit through the
// EVENTS constant or a wrapper (emitMirrorEvent) is invisible above. This backstop is textual: any
// file that spells the name at all, quoted or as the constant, is one of the emitters, the
// contract that declares it, or the map that scopes it.
test('no file outside the space-wide emitters spells event:files-updated', (t) => {
  const allowed = new Set([...SPACE_WIDE_LISTING_EMITTERS, 'shared/contract/events.js', 'shared/core/ipc-events.js'])
  const spelled = /['"`]event:files-updated['"`]|\bFILES_UPDATED\b/
  const outside = walk(SRC)
    .filter((file) => spelled.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(SRC, file).split(path.sep).join('/'))
    .filter((rel) => !allowed.has(rel))
  t.alike(outside, [], 'a wrapped or constant-named files-updated emit is still a space-wide poke, and needs the allowlist')
})

// REGRESSION: the creator-divergence CLEAR transition emitted nothing, so an open view kept the
// "approvals paused" banner until an unrelated refresh. The set path emits; the clear must too.
// The behavioral emit rides the handshake/grant flow; this pins the invariant that clear is never
// silent (both worker call sites emit next to the clear).
test('REGRESSION: the creator-divergence clear transition is never silent', (t) => {
  const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8')
  // Matches the three shapes the emit takes across the two files: `ipc.emit`, `ipcRef.emit`, and the
  // accessor form `getIpc()?.emit` the extracted gates use (the handle is null until the worker
  // wires it, so it is read at emit time). This guard is TEXTUAL: it proves an emit is written next
  // to the clear, not that it executes — `no-undef` on the data layer is what catches an unbound
  // identifier, after a version of this shipped where the emit threw and this test still passed.
  const emitRe = /(ipc(Ref)?|getIpc\(\)\??)\.?\??\.emit\(\s*['"`]event:membership-creator-divergence/
  // Assert EVERY clearCreatorDivergence call site emits nearby — not just that one match exists —
  // so adding a new silent clear site fails the guard.
  const eachClearEmits = (rel) => {
    const lines = read(rel).split('\n')
    let sites = 0
    lines.forEach((line, i) => {
      if (!/\bclearCreatorDivergence\(spaceId\)/.test(line)) return
      sites++
      t.ok(emitRe.test(lines.slice(i, i + 3).join('\n')), `${rel}: clear at line ${i + 1} emits the divergence event`)
    })
    t.ok(sites > 0, `${rel}: has a divergence clear site`)
  }
  // The admission gates moved out of swarm.js; the guard follows the call site, not the file.
  eachClearEmits('shared/network/admission-gates.js')
  eachClearEmits('worker/ipc/membership.js')
})
