import test from 'brittle'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'

const here = path.dirname(fileURLToPath(import.meta.url))
const src = readFileSync(path.join(here, '..', '..', 'src', 'renderer', 'hooks', 'useFolderBatch.ts'), 'utf8')

// The request that downloads a selection is answered once the worker has handed every file of the
// batch to the engine, which for a folder near the ceiling takes minutes. The default request
// timeout would reject it while the downloads carry on: the window then drops the batch, its strip
// counts the queue again, and the person is told the transfer failed.
test('REGRESSION (FIX-807: a large batch outlives the request timeout): the batch request has no time limit', (t) => {
  const call = src.match(/request\('share:read-selection',[^\n]*\)/)
  t.ok(call, 'the hook sends the batch request')
  t.ok(/\}, 0\)$/.test(call?.[0] ?? ''), 'and passes 0, which is no timeout')
})
