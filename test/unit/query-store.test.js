import test from 'brittle'
import {
  configureQueryStore, fetchQuery, invalidate, keyOf, peek, subscribeKey, resetQueryStore,
  setQueryData, refetchQuery, invalidateKey, pruneByParam, resyncQueries, subscribeHint,
  readQuery, rereadQuery,
} from '../../src/renderer/store/query-store.js'

// A transport that records every call and lets a test settle each one by hand, so concurrency is
// asserted structurally rather than by timing.
function fakeTransport() {
  const calls = []
  const pending = []
  const aborted = []
  // Rejects on abort, because the real transport does: request() deletes its pending entry, writes
  // the cancel frame and rejects. A double that only recorded the abort would leave every abandoned
  // read pending forever and hide exactly the case these tests exist for.
  const request = (type, params, opts) => {
    calls.push({ type, params, signal: opts?.signal ?? null })
    return new Promise((resolve, reject) => {
      pending.push({ resolve, reject })
      opts?.signal?.addEventListener('abort', () => {
        aborted.push(type)
        const err = new Error('cancelled: ' + type)
        err.code = 'ECANCELLED'
        reject(err)
      })
    })
  }
  return {
    request, calls, aborted,
    settle: (i, value) => pending[i].resolve(value),
    fail: (i, err) => pending[i].reject(err),
    count: () => calls.length,
  }
}

function setup(t) {
  resetQueryStore()
  const transport = fakeTransport()
  configureQueryStore({ request: transport.request })
  t.teardown(() => resetQueryStore())
  return transport
}

const tick = () => new Promise((r) => setTimeout(r, 0))

test('keyOf is stable across param order and distinguishes values', (t) => {
  t.is(keyOf('spaces:list'), 'spaces:list', 'no params means no suffix')
  t.is(keyOf('space:members', { a: 1, b: 2 }), keyOf('space:members', { b: 2, a: 1 }), 'order-independent')
  t.not(keyOf('space:members', { spaceId: 'A' }), keyOf('space:members', { spaceId: 'B' }))
})

// REGRESSION (FIX-QUERY-DEDUP: five useSpaces() call sites each issued their own spaces:list, and
// two hooks each fetched space:members. Nine of the thirteen round-trips one member change costs
// are the same request issued concurrently by a different subscriber.)
test('REGRESSION (FIX-QUERY-DEDUP): concurrent reads of one key issue a single request', async (t) => {
  const tr = setup(t)
  const a = fetchQuery('spaces:list')
  const b = fetchQuery('spaces:list')
  const c = fetchQuery('spaces:list')
  t.is(tr.count(), 1, 'three callers, one request')

  tr.settle(0, [{ spaceId: 'S1' }])
  const [ra, rb, rc] = await Promise.all([a, b, c])
  t.alike(ra, [{ spaceId: 'S1' }])
  t.alike(rb, ra, 'every joined caller gets the same value')
  t.alike(rc, ra)
})

test('a rejection reaches every joined caller and the entry retries afterwards', async (t) => {
  const tr = setup(t)
  const a = fetchQuery('spaces:list')
  const b = fetchQuery('spaces:list')
  const err = new Error('offline')

  tr.fail(0, err)
  await t.exception(a, 'the first caller sees the failure')
  await b.then(() => t.fail('should reject'), (e) => t.is(e, err, 'and so does the joined caller'))

  // The promise must be cleared, or the entry would be stuck on a poisoned promise forever.
  fetchQuery('spaces:list')
  t.is(tr.count(), 2, 'the next call retries rather than joining the dead read')
})

test('a cached value survives invalidation so a view can paint instantly', async (t) => {
  const tr = setup(t)
  const scope = { kind: 'files', spaceId: 'S1' }
  const p = fetchQuery('files:list', { spaceId: 'S1' }, scope)
  tr.settle(0, ['a.txt'])
  await p

  const key = keyOf('files:list', { spaceId: 'S1' })
  t.alike(peek(key).data, ['a.txt'])

  invalidate({ kind: 'files', spaceId: 'S1' })
  t.alike(peek(key).data, ['a.txt'], 'the stale value is still there to render')
  t.is(peek(key).loading, false, 'and nothing is in flight until someone refetches')
})

// The latest-wins property, previously hand-rolled as a seqRef in five hooks and missing in four.
test('an in-flight response that lands after an invalidate is discarded', async (t) => {
  const tr = setup(t)
  const scope = { kind: 'files', spaceId: 'S1' }
  const first = fetchQuery('files:list', { spaceId: 'S1' }, scope)
  invalidate({ kind: 'files', spaceId: 'S1' })

  tr.settle(0, ['stale'])
  await first
  const key = keyOf('files:list', { spaceId: 'S1' })
  t.is(peek(key).data, undefined, 'the superseded response never became the value')

  const second = fetchQuery('files:list', { spaceId: 'S1' }, scope)
  tr.settle(1, ['fresh'])
  await second
  t.alike(peek(key).data, ['fresh'], 'the read issued after the invalidate wins')
})

test('invalidate matches by scope predicate, not by key', async (t) => {
  const tr = setup(t)
  await settleAll(tr, [
    fetchQuery('files:list', { spaceId: 'S1' }, { kind: 'files', spaceId: 'S1' }),
    fetchQuery('files:list', { spaceId: 'S2' }, { kind: 'files', spaceId: 'S2' }),
    fetchQuery('share:list', { spaceId: 'S1' }, { kind: 'shares', spaceId: 'S1' }),
  ])

  const touched = invalidate({ kind: 'files', spaceId: 'S1' })
  t.alike(touched, [keyOf('files:list', { spaceId: 'S1' })], 'only the matching entry')
})

test('a broad hint invalidates every entry of its kind in the space', async (t) => {
  const tr = setup(t)
  await settleAll(tr, [
    fetchQuery('share:list-files', { spaceId: 'S1', shareId: 'A' }, { kind: 'share-files', spaceId: 'S1', shareId: 'A' }),
    fetchQuery('share:list-files', { spaceId: 'S1', shareId: 'B' }, { kind: 'share-files', spaceId: 'S1', shareId: 'B' }),
  ])
  const touched = invalidate({ kind: 'share-files', spaceId: 'S1' })
  t.is(touched.length, 2, 'a hint with no shareId is a wildcard across the space')
})

test('a narrow hint leaves a sibling share alone', async (t) => {
  const tr = setup(t)
  await settleAll(tr, [
    fetchQuery('share:list-files', { spaceId: 'S1', shareId: 'A' }, { kind: 'share-files', spaceId: 'S1', shareId: 'A' }),
    fetchQuery('share:list-files', { spaceId: 'S1', shareId: 'B' }, { kind: 'share-files', spaceId: 'S1', shareId: 'B' }),
  ])
  const touched = invalidate({ kind: 'share-files', spaceId: 'S1', shareId: 'A' })
  t.is(touched.length, 1, 'only share A')
})

test('subscribers are notified on settle and stop after unsubscribe', async (t) => {
  const tr = setup(t)
  const key = keyOf('spaces:list')
  let hits = 0
  const unsub = subscribeKey(key, () => { hits += 1 })

  const p = fetchQuery('spaces:list')
  t.is(hits, 0, 'starting a read changes nothing a view can see — it was already loading with no data')
  tr.settle(0, ['x'])
  await p
  t.is(hits, 1, 'notified when the value arrives')

  unsub()
  const q = fetchQuery('spaces:list')
  tr.settle(1, ['y'])
  await q
  t.is(hits, 1, 'an unsubscribed callback is never called again')
})

// useSyncExternalStore compares snapshots by identity: a fresh object per read would re-render
// forever, and a stale one would never re-render at all.
test('the snapshot is a stable reference between changes and a new one after', async (t) => {
  const tr = setup(t)
  const key = keyOf('spaces:list')
  const before = peek(key)
  t.is(peek(key), before, 'repeated reads return the same object')

  const p = fetchQuery('spaces:list')
  tr.settle(0, ['x'])
  await p
  const after = peek(key)
  t.not(after, before, 'a settle produces a new snapshot')
  t.is(peek(key), after, 'which is then stable again')
})

async function settleAll(tr, promises) {
  promises.forEach((_, i) => tr.settle(i, []))
  await Promise.all(promises)
}

// Most views re-derive on more than one scope — useSpaces on members and join-requests,
// useSpaceStorage on files, share-files and shares. An entry that held one scope would miss
// invalidations the hook depends on.
test('an entry watching several scopes is invalidated by any of them', async (t) => {
  const tr = setup(t)
  const p = fetchQuery('spaces:list', {}, [{ kind: 'members' }, { kind: 'join-requests' }])
  tr.settle(0, ['seed'])
  await p

  t.is(invalidate({ kind: 'members', spaceId: 'S1' }).length, 1, 'the members axis matches')
  t.is(invalidate({ kind: 'join-requests', spaceId: 'S1' }).length, 1, 'and so does join-requests')
  t.is(invalidate({ kind: 'shares', spaceId: 'S1' }).length, 0, 'an unrelated kind does not')
})

test('a single scope may still be passed unwrapped', async (t) => {
  const tr = setup(t)
  const p = fetchQuery('files:list', { spaceId: 'S1' }, { kind: 'files', spaceId: 'S1' })
  tr.settle(0, [])
  await p
  t.is(invalidate({ kind: 'files', spaceId: 'S1' }).length, 1)
})

// event:state pushes the space list instead of answering a fetch. A pushed value has to land in the
// same entry a fetch would fill, or the two views of one fact disagree.
test('setQueryData fills the entry a fetch would have filled', async (t) => {
  setup(t)
  const key = setQueryData('spaces:list', {}, ['pushed'], { kind: 'members' })
  t.alike(peek(key).data, ['pushed'])
  t.is(peek(key).loading, false)
})

test('a pushed value supersedes an in-flight read', async (t) => {
  const tr = setup(t)
  const inFlight = fetchQuery('spaces:list')
  setQueryData('spaces:list', {}, ['pushed'])

  tr.settle(0, ['stale-fetch'])
  await inFlight
  t.alike(peek(keyOf('spaces:list')).data, ['pushed'],
    'the fetch that was already running cannot overwrite fresher pushed data')
})

// REGRESSION (FIX-367-STORE: a hook reads the snapshot on its FIRST render, before the effect that
// fetches has run. An entry that reported loading:false there would let SpaceScreen paint the
// "nothing shared yet" hero over a space whose content is still arriving — the same flash FIX-367
// fixed, reintroduced by the store.)
test('REGRESSION (FIX-367-STORE): an unfetched entry reports loading, not empty', (t) => {
  setup(t)
  const snap = peek(keyOf('spaces:list'))
  t.is(snap.data, undefined, 'no data yet')
  t.is(snap.loading, true, 'and it says so, so the empty hero stays down')
})

test('a settled entry stops reporting loading, including a failed one', async (t) => {
  const tr = setup(t)
  const ok = fetchQuery('spaces:list')
  tr.settle(0, ['a'])
  await ok
  t.is(peek(keyOf('spaces:list')).loading, false, 'resolved')

  const bad = fetchQuery('files:list', { spaceId: 'S1' })
  tr.fail(1, new Error('nope'))
  await bad.catch(() => {})
  t.is(peek(keyOf('files:list', { spaceId: 'S1' })).loading, false,
    'a failure settles too — otherwise a broken read spins forever')
})

test('a cached entry refetching still reports loading, with its stale data', async (t) => {
  const tr = setup(t)
  const scope = { kind: 'files', spaceId: 'S1' }
  const p = fetchQuery('files:list', { spaceId: 'S1' }, scope)
  tr.settle(0, ['old'])
  await p

  fetchQuery('files:list', { spaceId: 'S1' }, scope)
  const snap = peek(keyOf('files:list', { spaceId: 'S1' }))
  t.alike(snap.data, ['old'], 'the stale rows are still renderable')
  t.is(snap.loading, true, 'while the refresh runs')
})

// REGRESSION (FIX-QUERY-REFETCH: invalidate marked an entry stale and nothing refetched it — the
// hook's effect only re-runs when its key changes. A view would show stale data forever while the
// store reported it had "invalidated" the entry.)
test('REGRESSION (FIX-QUERY-REFETCH): an invalidated entry a view is watching refetches', async (t) => {
  const tr = setup(t)
  const scope = { kind: 'files', spaceId: 'S1' }
  const p = fetchQuery('files:list', { spaceId: 'S1' }, scope)
  tr.settle(0, ['old'])
  await p

  const unsub = subscribeKey(keyOf('files:list', { spaceId: 'S1' }), () => {})
  invalidate({ kind: 'files', spaceId: 'S1' })
  await tick()

  t.is(tr.count(), 2, 'the watched entry refetched itself')
  tr.settle(1, ['new'])
  await tick()
  t.alike(peek(keyOf('files:list', { spaceId: 'S1' })).data, ['new'])
  unsub()
})

test('an entry nobody is watching is left stale rather than refetched', async (t) => {
  const tr = setup(t)
  const scope = { kind: 'files', spaceId: 'S1' }
  const p = fetchQuery('files:list', { spaceId: 'S1' }, scope)
  tr.settle(0, ['old'])
  await p

  invalidate({ kind: 'files', spaceId: 'S1' })
  await tick()
  t.is(tr.count(), 1, 'no refetch for a view nobody has mounted')
})

// A large index emits one hint per catalog append. Without a window the storage summary would
// re-drain every share on every append.
test('coalescing collapses a burst of hints into one leading and one trailing refetch', async (t) => {
  const tr = setup(t)
  const scope = { kind: 'files', spaceId: 'S1' }
  const p = fetchQuery('space:storage-summary', { spaceId: 'S1' }, scope, { coalesceMs: 30 })
  tr.settle(0, { totalBytes: 1 })
  await p

  const unsub = subscribeKey(keyOf('space:storage-summary', { spaceId: 'S1' }), () => {})
  for (let i = 0; i < 5; i++) invalidate({ kind: 'files', spaceId: 'S1' })
  t.is(tr.count(), 2, 'the first hint refetches at once')
  tr.settle(1, { totalBytes: 2 })
  await new Promise((r) => setTimeout(r, 80))

  t.is(tr.count(), 3, 'five hints: one immediate refetch, one trailing — not five')
  unsub()
})

// REGRESSION (FIX-QUERY-STARVE: a resettable debounce restarts its window on every hint, so a hint
// stream faster than the window — which is exactly what a large index produces, one per catalog
// append — postpones the refetch forever and the view freezes at its pre-index value.)
test('REGRESSION (FIX-QUERY-STARVE): a sustained hint stream still refreshes the view', async (t) => {
  const tr = setup(t)
  const scope = { kind: 'files', spaceId: 'S1' }
  const p = fetchQuery('space:storage-summary', { spaceId: 'S1' }, scope, { coalesceMs: 50 })
  tr.settle(0, { totalBytes: 1 })
  await p
  const unsub = subscribeKey(keyOf('space:storage-summary', { spaceId: 'S1' }), () => {})

  const before = tr.count()
  let answered = before
  // A hint every 20 ms for 300 ms — faster than the 50 ms window, the shape a large index emits —
  // against a worker that answers each read between two hints.
  const stream = setInterval(() => {
    while (answered < tr.count()) tr.settle(answered++, { totalBytes: answered })
    invalidate({ kind: 'files', spaceId: 'S1' })
  }, 20)
  await new Promise((r) => setTimeout(r, 300))
  clearInterval(stream)

  const refetches = tr.count() - before
  t.ok(refetches >= 4, `the view kept refreshing under a sustained stream (${refetches} refetches)`)
  unsub()
})

// The store already DISCARDED a response whose seq is stale — every one of these sites bumps seq
// precisely to abandon a read. The worker was the only party that never learned.
test('a read the store abandons is aborted, not just ignored', async (t) => {
  const tr = setup(t)
  fetchQuery('share:list-files', { shareId: 'a' }, ['shareFiles:sp:a']).catch(() => {})
  t.ok(tr.calls[0].signal, 'the store hands the transport a signal')
  invalidate('shareFiles:sp:a')
  t.alike(tr.aborted, ['share:list-files'], 'invalidate aborts the read it discarded')
})

test('refetchQuery aborts the in-flight read it deliberately does not join', async (t) => {
  const tr = setup(t)
  fetchQuery('space:members', { spaceId: 'sp' }).catch(() => {})
  refetchQuery('space:members', { spaceId: 'sp' }).catch(() => {})
  t.alike(tr.aborted, ['space:members'], 'the pre-mutation read is stopped, not merely abandoned')
  t.is(tr.count(), 2, 'and a fresh one was issued')
})

test('setQueryData aborts the read its pushed value supersedes', async (t) => {
  const tr = setup(t)
  fetchQuery('spaces:list').catch(() => {})
  setQueryData('spaces:list', {}, [{ id: 'x' }])
  t.alike(tr.aborted, ['spaces:list'])
})

test('invalidateKey aborts a dropped entry whether or not it has subscribers', async (t) => {
  const tr = setup(t)
  fetchQuery('space:members', { spaceId: 'gone' }).catch(() => {})
  const key = keyOf('space:members', { spaceId: 'gone' })
  const off = subscribeKey(key, () => {})
  invalidateKey((k) => k === key)
  t.alike(tr.aborted, ['space:members'], 'watched entry: abandoned and aborted')
  off()

  tr.aborted.length = 0
  fetchQuery('space:members', { spaceId: 'orphan' }).catch(() => {})
  invalidateKey((k) => k === keyOf('space:members', { spaceId: 'orphan' }))
  t.alike(tr.aborted, ['space:members'], 'unwatched entry is deleted outright, and still aborted first')
})

// The eviction the four prune callers make. The interesting cases are the ones a hand-rolled
// predicate got wrong: a key of the right type but a param it cannot read must be KEPT, because
// evicting on a failed parse drops live data.
test('pruneByParam evicts by a named param and keeps what it cannot read', (t) => {
  setup(t)
  const live = ['a']
  for (const id of ['a', 'b']) {
    fetchQuery('space:members', { spaceId: id }).catch(() => {})
    fetchQuery('share:list', { spaceId: id }).catch(() => {})
  }
  // Same type, a second param — the id must still be read out of the middle of the key.
  fetchQuery('space:members', { spaceId: 'b', since: '7' }).catch(() => {})
  // Right type, no param at all, and a type the caller did not name.
  fetchQuery('space:members').catch(() => {})
  fetchQuery('spaces:list').catch(() => {})

  const dropped = pruneByParam(['space:members'], 'spaceId', live).sort()
  t.alike(dropped, [
    keyOf('space:members', { spaceId: 'b' }),
    keyOf('space:members', { spaceId: 'b', since: '7' }),
  ].sort(), 'only the dead ids of the named type, param read wherever it sits in the key')
  setQueryData('space:members', { spaceId: 'a' }, [{ key: 'k' }])
  pruneByParam(['space:members'], 'spaceId', live)
  t.alike(peek(keyOf('space:members', { spaceId: 'a' })).data, [{ key: 'k' }], 'a live id keeps its value')
  t.alike(pruneByParam(['space:members'], 'spaceId', []).sort(),
    [keyOf('space:members', { spaceId: 'a' })],
    'a key with no spaceId is kept even when nothing is live')
})

test('a settled read leaves no controller behind for a later abandon to fire', async (t) => {
  const tr = setup(t)
  const p = fetchQuery('spaces:list')
  tr.settle(0, [])
  await p
  invalidate('files:sp')
  t.alike(tr.aborted, [], 'nothing to abort — the settle released the controller')
})

test('a second fetch does not strand the first controller', async (t) => {
  // The release guard: a settling read must not clear a controller a NEWER read installed, or the
  // newer one becomes uncancellable.
  const tr = setup(t)
  fetchQuery('spaces:list').catch(() => {})
  refetchQuery('spaces:list').catch(() => {})   // abandons #0, installs #1
  tr.settle(0, ['stale'])                        // the abandoned read answers late
  await tick()
  tr.aborted.length = 0
  invalidate('files:sp')                         // no scope match, must not abort
  refetchQuery('spaces:list').catch(() => {})    // this one must abort #1
  t.alike(tr.aborted, ['spaces:list'], 'the live controller survived the late settle of the old read')
})

// Cancellation is an OPTIMISATION and must be invisible to callers: an abandoned read resolved with
// the entry's value before the worker was ever told to stop, and it still does. Without the
// ECANCELLED branch in fetchQuery, switching cancellation on would have turned every
// invalidate-during-a-read into a rejection that five hooks and useQuery never used to see.
test('an abandoned read still resolves with the entry value, and never poisons it', async (t) => {
  const tr = setup(t)
  const key = keyOf('spaces:list')
  subscribeKey(key, () => {})
  const first = fetchQuery('spaces:list')
  tr.settle(0, [{ id: 'good' }])
  await first

  const abandoned = fetchQuery('spaces:list')
  const second = refetchQuery('spaces:list')
  t.alike(tr.aborted, ['spaces:list'], 'the abandoned read was aborted at the transport')
  t.alike(await abandoned, [{ id: 'good' }], 'yet the caller sees the entry value, not a rejection')
  t.is(peek(key).error, null, 'and the entry carries no error from a read it had already dropped')

  tr.settle(tr.count() - 1, [{ id: 'fresh' }])
  await second
  t.alike(peek(key).data, [{ id: 'fresh' }], 'the replacement read lands normally')
})

// The narrowness of that branch: only OUR cancellation is swallowed. A worker that ignores the
// signal and then fails for a real reason — the case the router deliberately supports, since
// cancellation is advisory — must still surface that failure to whoever is holding the promise.
test('a genuine failure on an abandoned read is still rethrown', async (t) => {
  resetQueryStore()
  const pending = []
  // No abort wiring: this stands in for a handler that ignores the signal and fails on its own.
  configureQueryStore({ request: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) })
  t.teardown(() => resetQueryStore())

  const failing = fetchQuery('spaces:list')
  refetchQuery('spaces:list').catch(() => {})
  pending[0].reject(new Error('worker exploded'))
  await t.exception(failing, /worker exploded/, 'not every error on a stale read is ours to swallow')
})

// The mechanism the two folder-status hooks were migrated onto. Both bugs were shapes the store
// already forbids; what they lacked was a store. Asserted here on the store rather than on the
// hooks, because the fence is what closes the whole class — not the two call sites that had it.
test('ADOPT-A1: a read for one share cannot land in another share entry', async (t) => {
  const tp = setup(t)
  const params = (shareId) => ({ spaceId: 'sp1', shareId })

  // The navigation: FolderScreen opens share A, then the user picks share B while A's read is in
  // flight. Two different entries, because params are part of the key.
  void fetchQuery('foreign-folder:get', params('A'), null)
  void fetchQuery('foreign-folder:get', params('B'), null)
  t.is(tp.count(), 2, 'two entries, two reads — not one entry racing itself')

  tp.settle(1, { shareId: 'B', status: 'active' })
  tp.settle(0, { shareId: 'A', status: 'paused-enospc' })   // A resolves LAST
  await tick()

  t.is(peek(keyOf('foreign-folder:get', params('B'))).data.status, 'active', "B keeps B's answer")
  t.is(peek(keyOf('foreign-folder:get', params('A'))).data.status, 'paused-enospc', "and A keeps A's")
})

test('ADOPT-A1: an unmounted mirror reads as no mount, not as the last mount', async (t) => {
  const tp = setup(t)
  void fetchQuery('foreign-folder:get', { spaceId: 'sp1', shareId: 'sh1' }, null)
  tp.settle(0, { shareId: 'sh1', status: 'paused-enospc' })
  await tick()

  // What the hook does once share.role leaves 'mirrored': the id is empty, so useQuery is disabled
  // and reads a DIFFERENT (never-fetched) entry. The hand-rolled version returned early and left
  // its state untouched, so the fault strip and its Retry button kept rendering.
  const empty = peek(keyOf('foreign-folder:get', { spaceId: 'sp1', shareId: '' }))
  t.is(empty.data, undefined, 'the empty-id entry holds nothing')
  t.is(tp.count(), 1, 'and nothing was requested for it')
})

test('ADOPT-A2: a slow listing read cannot overwrite the fast one that superseded it', async (t) => {
  const tp = setup(t)
  const scopes = [{ kind: 'shares' }]
  const rows = (status) => [{ spaceId: 'sp1', shareId: 'sh1', status }]

  void fetchQuery('owned-folder:list-all', {}, scopes)
  // The second mount-status event: refetchQuery abandons the first read rather than joining it,
  // which is what the two hand-rolled derive() calls could not do — both passed their `alive`
  // check and the later-RESOLVING one won, regardless of which was issued first.
  void refetchQuery('owned-folder:list-all', {}, scopes)
  t.is(tp.count(), 2, 'the second read did not join the first')

  tp.settle(1, rows('active'))
  tp.settle(0, rows('mount-point-gone'))   // the stat'd-a-stalled-mount read, landing last
  await tick()

  t.is(
    peek(keyOf('owned-folder:list-all')).data[0].status,
    'active',
    'the newer read wins on issue order, not arrival order — no "Source folder is missing" over a healthy folder',
  )
  t.ok(tp.aborted.includes('owned-folder:list-all'), 'and the superseded read was actually cancelled')
})

test('ADOPT-A2: the paramless listing keeps its wildcard scope whichever hook mounts first', async (t) => {
  const tp = setup(t)
  // useOwnedMount and useShares read the SAME entry. An entry keeps the scopes it was first
  // registered with, so if either narrowed them to a spaceId, only the first space visited in the
  // session could ever invalidate it.
  void fetchQuery('owned-folder:list-all', {}, [{ kind: 'shares' }])
  void fetchQuery('owned-folder:list-all', {}, [{ kind: 'shares' }])
  tp.settle(0, [])
  await tick()

  const touched = invalidate({ kind: 'shares', spaceId: 'a-space-never-visited-first' })
  t.ok(touched.includes('owned-folder:list-all'), 'a hint for any space reaches the shared listing')
})

// A new worker generation re-reads what the old one answered. The distinction that matters is
// between a re-read and a purge: a purge blanks every screen the moment the engine restarts.
test('a resync refetches every watched entry without blanking it', async (t) => {
  const tr = setup(t)
  subscribeKey(keyOf('spaces:list'), () => {})
  fetchQuery('spaces:list', {}, null)
  tr.settle(0, ['one'])
  await tick()
  const before = peek(keyOf('spaces:list')).data

  const keys = resyncQueries()
  t.alike(keys, [keyOf('spaces:list')], 'the watched entry was refetched')
  t.is(peek(keyOf('spaces:list')).data, before, 'and its data is the SAME object throughout — no screen blanks')
  t.is(tr.count(), 2, 'a second read went out')
  tr.settle(1, ['two'])
  await tick()
  t.alike(peek(keyOf('spaces:list')).data, ['two'])
})

test('a resync drops what nobody is watching, so the map stays bounded', async (t) => {
  const tr = setup(t)
  fetchQuery('spaces:list', {}, null)
  tr.settle(0, ['one'])
  await tick()
  resyncQueries()
  t.is(tr.count(), 1, 'an unwatched entry is not refetched')
  t.is(peek(keyOf('spaces:list')).data, undefined, 'it was dropped rather than kept stale')
})

test('a resync aborts the read the dead worker was never going to answer', async (t) => {
  const tr = setup(t)
  subscribeKey(keyOf('spaces:list'), () => {})
  fetchQuery('spaces:list', {}, null).catch(() => {})
  resyncQueries()
  t.alike(tr.aborted, ['spaces:list'])
})

test('a resync keeps an error until the re-read answers', async (t) => {
  const tr = setup(t)
  subscribeKey(keyOf('spaces:list'), () => {})
  fetchQuery('spaces:list', {}, null).catch(() => {})
  tr.fail(0, Object.assign(new Error('gone'), { code: 'WORKER_UNAVAILABLE' }))
  await tick()
  resyncQueries()
  t.is(peek(keyOf('spaces:list')).error.message, 'gone', 'the explained failure stays until it is replaced')
})

// REGRESSION (FIX-QS-DROP: dropping an entry nobody was watching aborted its read without bumping
// `seq`, so the cancellation came back as a live failure: it wrote `error` onto an entry already
// removed from the map and rethrew at whoever was awaiting the fetch. The watched branch abandoned
// first; the two disagreed, and only every caller happening to hold a `.catch` hid it.)
test('REGRESSION (FIX-QS-DROP: dropping an unwatched entry resolves its read quietly)', async (t) => {
  const tr = setup(t)
  const dropped = fetchQuery('spaces:list', {}, null)
  invalidateKey(() => true)
  await t.execution(dropped, 'our own abort is not a failure the caller has to handle')
  t.alike(tr.aborted, ['spaces:list'], 'and the worker was still told to stop')
  t.is(peek(keyOf('spaces:list')).error, null, 'nothing was written back onto the entry that was removed')

  const resynced = fetchQuery('space:members', { spaceId: 's1' }, null)
  resyncQueries()
  await t.execution(resynced, 'the resync drops by the same rule')
})

// A reader that follows its view by asking what changed holds no entry for the store to re-read:
// it is told of the hints for its scopes, and of a new worker generation.
test('a hint watcher hears the hints for its scopes and a resync, and nothing after it leaves', (t) => {
  setup(t)
  const heard = []
  const off = subscribeHint([{ kind: 'share-files', spaceId: 's1', shareId: 'a' }], (event) => heard.push(event))

  invalidate({ kind: 'share-files', spaceId: 's1', shareId: 'a' })
  invalidate({ kind: 'share-files', spaceId: 's1', shareId: 'b' })
  invalidate({ kind: 'share-files', spaceId: 's2', shareId: 'a' })
  invalidate({ kind: 'members', spaceId: 's1' })
  t.alike(heard, [{ resync: false }], 'its own share only')

  invalidate({ kind: 'share-files', spaceId: 's1' })
  t.is(heard.length, 2, 'and the space-wide hint, which may have changed any listing')

  resyncQueries()
  t.alike(heard[2], { resync: true }, 'a new worker generation is said as such')

  off()
  invalidate({ kind: 'share-files', spaceId: 's1', shareId: 'a' })
  resyncQueries()
  t.is(heard.length, 3)
})

// REGRESSION (FIX-806: a hint gave up the read a watched entry had in flight and started another.
// While a folder downloads there is a hint for every file, so a read that took longer than the gap
// between two hints never landed: the count on screen stood still until the hints stopped.)
test('REGRESSION (FIX-806): a read slower than the hints still lands while they keep coming', async (t) => {
  const tr = setup(t)
  const scope = { kind: 'share-files', spaceId: 'S1', shareId: 'a' }
  const key = keyOf('share:list-under-way', { spaceId: 'S1' })
  const first = fetchQuery('share:list-under-way', { spaceId: 'S1' }, scope, { coalesceMs: 20 })
  tr.settle(0, { done: 0 })
  await first
  const unsub = subscribeKey(key, () => {})

  invalidate(scope)
  t.is(tr.count(), 2, 'the first hint reads at once')
  invalidate(scope)
  invalidate(scope)
  t.alike(tr.aborted, [], 'a later hint does not give that read up')
  t.is(tr.count(), 2, 'nor start a second one beside it')

  tr.settle(1, { done: 40 })
  await tick()
  t.alike(peek(key).data, { done: 40 }, 'its answer is shown, though hints came while it was read')

  await new Promise((r) => setTimeout(r, 60))
  t.is(tr.count(), 3, 'and what changed meanwhile is read once more')
  invalidate(scope)
  tr.settle(2, { done: 90 })
  await tick()
  t.alike(peek(key).data, { done: 90 })
  await new Promise((r) => setTimeout(r, 60))
  t.is(tr.count(), 4, 'the last hint is followed by a read of its own')
  unsub()
})

// The worker writes an answer and the next hint one after the other, and a busy window reads both
// in one go: the hint is then handled before the answer's promise has been delivered.
test('REGRESSION (FIX-806): an answer that arrives just ahead of a hint is kept', async (t) => {
  const tr = setup(t)
  const scope = { kind: 'share-files', spaceId: 'S1', shareId: 'a' }
  const key = keyOf('share:list-under-way', { spaceId: 'S1' })
  const unsub = subscribeKey(key, () => {})
  fetchQuery('share:list-under-way', { spaceId: 'S1' }, scope).catch(() => {})

  tr.settle(0, { done: 7 })
  invalidate(scope)
  await tick()
  t.alike(peek(key).data, { done: 7 }, 'the answer is shown')
  t.is(tr.count(), 2, 'and the hint reads again')
  unsub()
})

test('a hint during a read that fails is still read again', async (t) => {
  const tr = setup(t)
  const scope = { kind: 'share-files', spaceId: 'S1', shareId: 'a' }
  const key = keyOf('share:list-under-way', { spaceId: 'S1' })
  const unsub = subscribeKey(key, () => {})
  fetchQuery('share:list-under-way', { spaceId: 'S1' }, scope).catch(() => {})

  invalidate(scope)
  tr.fail(0, Object.assign(new Error('IPC timeout'), { code: 'TIMEOUT' }))
  await tick()
  t.is(tr.count(), 2, 'the change the hint named is not left unread')
  tr.settle(1, { done: 3 })
  await tick()
  t.alike([peek(key).data, peek(key).error], [{ done: 3 }, null])
  unsub()
})

test('a hint still gives up the read of an entry nobody is watching', async (t) => {
  const tr = setup(t)
  const scope = { kind: 'share-files', spaceId: 'S1', shareId: 'a' }
  fetchQuery('share:list-under-way', { spaceId: 'S1' }, scope).catch(() => {})
  invalidate(scope)
  t.alike(tr.aborted, ['share:list-under-way'])
})

// A list that dropped its subscription to a page scrolled away still has to hear of its answer.
test('a read reports that it settled to a reader that is not subscribed', async (t) => {
  const tr = setup(t)
  const key = keyOf('share:list-folder', { offset: 100 })
  const seen = []
  const onSettled = () => seen.push(peek(key).data ?? peek(key).error?.message)

  readQuery('share:list-folder', { offset: 100 }, null, { onSettled })
  await tick()
  t.alike(seen, [], 'nothing is reported while the read is on its way')
  tr.settle(0, 'first')
  await tick()
  t.alike(seen, ['first'], 'the answer is in the store when it is reported')

  rereadQuery('share:list-folder', { offset: 100 }, { onSettled })
  tr.settle(1, 'second')
  await tick()
  t.alike(seen, ['first', 'second'], 'a re-read reports too')

  rereadQuery('share:list-folder', { offset: 100 })
  tr.fail(2, new Error('gone'))
  await tick()
  t.is(peek(key).error?.message, 'gone', 'a failure stays on the entry, and a reader that asked for no report gets none')
})
