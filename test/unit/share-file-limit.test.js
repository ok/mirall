import test from 'brittle'
import { exceedsShareFileLimit } from '../../src/shared/folders/share-limits.js'
import { getMaxFilesPerShare, getListFilesCap, getRuntimeConfig, setRuntimeConfig } from '../../src/shared/core/runtime-config.js'
import { SHARE_FILE_CEILING, LIST_FILES_CAP, BATCH_MAX_ITEMS } from '../../src/shared/contract/limits.js'

// The admission gate behind the add-folder wizard: a folder with more files than a share may hold
// is refused up front, instead of being accepted and then silently listed short.
test('exceedsShareFileLimit is exclusive at the boundary', (t) => {
  const saved = getRuntimeConfig()
  t.teardown(() => setRuntimeConfig(saved))

  setRuntimeConfig({ ...saved, maxFilesPerShare: 5000 })
  t.absent(exceedsShareFileLimit(4999))
  t.absent(exceedsShareFileLimit(5000), 'exactly at the limit is ADMITTED')
  t.ok(exceedsShareFileLimit(5001), 'one over is refused')
})

test('an explicit 0 / Infinity disables the gate', (t) => {
  const saved = getRuntimeConfig()
  t.teardown(() => setRuntimeConfig(saved))

  setRuntimeConfig({ ...saved, maxFilesPerShare: 0 })
  t.is(getMaxFilesPerShare(), Infinity, '0 → uncapped (Infinity, comparable)')
  t.absent(exceedsShareFileLimit(150000), 'nothing exceeds a disabled gate')

  setRuntimeConfig({ ...saved, maxFilesPerShare: Infinity })
  t.is(getMaxFilesPerShare(), Infinity)
})

// A protective gate must fail SAFE: a malformed value falls back to the default rather than
// silently admitting an unbounded folder — the same contract getListFilesCap holds.
test('getMaxFilesPerShare fails safe to the default on a malformed value', (t) => {
  const saved = getRuntimeConfig()
  t.teardown(() => setRuntimeConfig(saved))

  for (const bad of [-1, NaN, 'lots', null, undefined, {}]) {
    setRuntimeConfig({ ...saved, maxFilesPerShare: bad })
    t.is(getMaxFilesPerShare(), 50000, `${String(bad)} → default (the gate stays ON, not disabled)`)
  }
})

// The ceiling is a promise made to users (the refusal names it, the website states it), so the
// shipped default is pinned through the read the gate itself makes.
test('a folder of 50,000 files is admitted by default, and 50,001 is refused', (t) => {
  const saved = getRuntimeConfig()
  t.teardown(() => setRuntimeConfig(saved))

  setRuntimeConfig({})
  t.is(SHARE_FILE_CEILING, 50000)
  t.is(getMaxFilesPerShare(), SHARE_FILE_CEILING)
  t.absent(exceedsShareFileLimit(50000), 'the ceiling itself is admitted')
  t.ok(exceedsShareFileLimit(50001))
})

// The whole-share read and a batch that names its files are bound by what one answer or one request
// can carry. Neither is the folder ceiling, and neither may follow it up unmeasured.
test('the whole-share read and a named batch do not grow with the folder ceiling', (t) => {
  const saved = getRuntimeConfig()
  t.teardown(() => setRuntimeConfig(saved))

  setRuntimeConfig({})
  t.is(getListFilesCap(), LIST_FILES_CAP)
  t.is(LIST_FILES_CAP, 5000)
  t.is(BATCH_MAX_ITEMS, 5000)
})
