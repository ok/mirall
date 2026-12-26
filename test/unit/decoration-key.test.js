import test from 'brittle'
import { shareDecoKey } from '../../src/shared/contract/decoration-key.js'

test('the key still keys by share and path', (t) => {
  for (const [shareId, relPath, expected] of [
    ['A', 'x.bin', 'A:x.bin'],
    ['share-1', 'nested/dir/x.bin', 'share-1:nested/dir/x.bin'],
    ['B', 'x:y.bin', 'B:x:y.bin'],
    ['', '', ':'],
  ]) {
    t.is(shareDecoKey(shareId, relPath), expected, `${shareId}:${relPath}`)
  }
})
