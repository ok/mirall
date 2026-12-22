import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { tmpDir } from '../helpers/bare-tmp.js'
import { volumeRootOf, volumeUnmounted } from '../../src/shared/folders/volume-root.js'

// Devices by folder; a folder not named has the device of the nearest one above it.
const devices = (table) => (dir) => {
  for (let at = dir; ; at = path.dirname(at)) {
    if (at in table) return table[at]
    if (path.dirname(at) === at) return null
  }
}
const same = (dir) => dir

test('the volume root is the nearest folder whose parent is on another device', (t) => {
  const mounted = { deviceOf: devices({ '/': 1, '/mnt/nas': 7, '/mnt/nas/deep': 9 }), resolve: same }
  t.is(volumeRootOf('/mnt/nas', mounted), '/mnt/nas', 'the mount point itself')
  t.is(volumeRootOf('/mnt/nas/a/b', mounted), '/mnt/nas', 'a folder below it')
  t.is(volumeRootOf('/mnt/nas/deep/x', mounted), '/mnt/nas/deep', 'a volume mounted in a volume')
  t.is(volumeRootOf('/home/ana', mounted), null, 'a folder of the system volume has none')
})

test('a volume is unmounted when its root is on its parent\'s device, or gone', (t) => {
  t.absent(volumeUnmounted('/mnt/nas', devices({ '/': 1, '/mnt/nas': 7 })), 'mounted')
  t.ok(volumeUnmounted('/mnt/nas', devices({ '/': 1 })), 'the empty mount point left behind')
  t.ok(volumeUnmounted('/mnt/nas', () => null), 'nothing there')
  t.absent(volumeUnmounted(null, devices({ '/': 1 })), 'a source on the system volume never is')
})

test('the real disk answers for a mounted and a plain folder', (t) => {
  if (Bare.platform !== 'win32') {
    t.is(volumeRootOf('/dev'), '/dev', 'a device filesystem is a volume of its own')
    t.absent(volumeUnmounted('/dev'))
  }
  const dir = path.join(tmpDir('volume-root'), 'plain')
  fs.mkdirSync(dir)
  t.not(volumeRootOf(dir), dir, 'a plain folder is no volume root')
  t.ok(volumeUnmounted(dir), 'and reads unmounted when recorded as one')
})
