import test from 'brittle'
import { countRuns, createDownloadRuns } from '../../src/shared/transfer/overlay/download-runs.js'
import { transferIdFor } from '../../src/shared/transfer/transfer-id.js'

const files = (...names) => names.map((relPath) => ({ relPath, size: 10 }))
const SPACE = 'sp'

test('a run counts what was asked for and what finished, and ends with its last file', (t) => {
  const runs = createDownloadRuns()
  t.is(runs.read(SPACE, 's1'), null)
  runs.ask(SPACE, 's1', files('a', 'b', 'c'))
  runs.finish(SPACE, 's1', 'a')
  t.alike(runs.read(SPACE, 's1'), { files: 3, bytes: 30, finished: 1, finishedBytes: 10 })
  runs.ask(SPACE, 's1', files('b', 'd'))
  t.is(runs.read(SPACE, 's1').files, 4, 'a second batch joins the run, and a file asked twice counts once')
  runs.finish(SPACE, 's1', 'elsewhere')
  t.is(runs.read(SPACE, 's1').finished, 1, 'a file nobody batched is not the run\'s')
  runs.drop(SPACE, 's1', 'b')
  t.is(runs.read(SPACE, 's1').files, 3, 'a file that will not come is not counted')
  runs.finish(SPACE, 's1', 'c')
  runs.finish(SPACE, 's1', 'd')
  t.is(runs.read(SPACE, 's1'), null)
})

test('a listing or a space that is cancelled ends its runs and no other', (t) => {
  const runs = createDownloadRuns()
  for (const [space, share] of [[SPACE, 's1'], [SPACE, 's2'], ['sp2', 's1']]) runs.ask(space, share, files('a'))
  runs.end(SPACE, 's1')
  t.alike([runs.read(SPACE, 's1'), runs.read(SPACE, 's2')?.files], [null, 1])
  runs.endSpace(SPACE)
  t.alike([runs.read(SPACE, 's2'), runs.read('sp2', 's1')?.files], [null, 1])
})

test('every way a download ends reaches the run before its event', (t) => {
  const runs = createDownloadRuns()
  const seen = []
  const note = () => { seen.push(runs.read(SPACE, 's1')?.files ?? 0) }
  const channel = countRuns({ emitComplete: note, emitError: note, emitCancelled: note, emitRemovedByOwner: note }, runs)
  const job = (relPath) => ({ spaceId: SPACE, shareId: 's1', relPath })
  runs.ask(SPACE, 's1', files('a', 'b', 'c', 'd', 'e'))
  channel.emitComplete(job('a'), '/x')
  t.is(runs.read(SPACE, 's1').finished, 1)
  channel.emitError(job('b'), 'E')
  channel.emitCancelled(SPACE, transferIdFor(SPACE, 's1', 'c'), '/k', null)
  channel.emitRemovedByOwner(SPACE, '/k', null, transferIdFor(SPACE, 's1', 'd'))
  t.alike(seen, [5, 4, 3, 2])
})
