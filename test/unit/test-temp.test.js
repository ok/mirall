// The runners move a suite's temp folders off the system's own temp folder on Windows, because the
// app refuses a mount root there. These cases pin where they go and that the app accepts the place.
import test from 'brittle'
import fs from 'node:fs'
import path from 'node:path'
import { openTestTemp, testTempRoot } from '../helpers/test-temp.mjs'
import { tmpPath } from '../helpers/tmp.js'
import { systemRootViolation, userSystemRootViolation } from '../../src/shared/folders/path-keys.js'

const HOME = 'C:\\Users\\me'
const WINDOWS_ENV = {
  SystemDrive: 'C:',
  APPDATA: HOME + '\\AppData\\Roaming',
  LOCALAPPDATA: HOME + '\\AppData\\Local',
  ProgramData: 'C:\\ProgramData',
}
const roots = { platform: 'win32', home: HOME, sep: '\\', getEnv: (name) => WINDOWS_ENV[name], fold: true }

test('only Windows gets a temp folder of its own', (t) => {
  t.is(testTempRoot({ platform: 'darwin', env: {} }), null)
  t.is(testTempRoot({ platform: 'linux', env: {} }), null)
  t.is(testTempRoot({ platform: 'win32', env: WINDOWS_ENV }), 'C:\\mirall-test-tmp')
})

test('the folder is on the system drive, and on C: when that is unknown', (t) => {
  t.is(testTempRoot({ platform: 'win32', env: { SystemDrive: 'D:' } }), 'D:\\mirall-test-tmp')
  t.is(testTempRoot({ platform: 'win32', env: {} }), 'C:\\mirall-test-tmp')
})

test('the app accepts a mount under it, which it refuses under the system temp folder', (t) => {
  const mount = testTempRoot({ platform: 'win32', env: WINDOWS_ENV }) + '\\mirall-peer-a-1700000000000-0d2177-0'
  t.is(userSystemRootViolation(mount, roots), null, 'no per-user system root holds it')
  t.is(systemRootViolation(mount, 'win32', '\\', true), null, 'and no system root does')

  const underSystemTemp = WINDOWS_ENV.LOCALAPPDATA + '\\Temp\\mirall-peer-a-1700000000000-0d2177-0'
  t.ok(userSystemRootViolation(underSystemTemp, roots), 'the system temp folder is under AppData')
})

test('where the system temp folder serves, a run changes nothing', (t) => {
  const run = openTestTemp({ root: null })
  t.alike(run.env, {})
  t.execution(run.dispose)
})

test('a run gets a folder of its own and takes it down with what was left in it', (t) => {
  const root = tmpPath('test-temp-root')
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }))
  const run = openTestTemp({ root, pid: 4242, now: 0x1a2b })

  t.is(run.env.TEMP, path.join(root, 'run-4242-1a2b'))
  t.is(run.env.TMP, run.env.TEMP)
  t.ok(fs.statSync(run.env.TEMP).isDirectory(), 'the folder exists before a test asks for it')

  fs.mkdirSync(path.join(run.env.TEMP, 'left-behind', 'deep'), { recursive: true })
  fs.writeFileSync(path.join(run.env.TEMP, 'left-behind', 'deep', 'file.bin'), 'x')
  run.dispose()

  t.absent(fs.existsSync(run.env.TEMP), 'the run folder is gone')
  t.absent(fs.existsSync(root), 'and the root with it, once it is empty')
})

test('a run leaves the folder of a run beside it', (t) => {
  const root = tmpPath('test-temp-root')
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }))
  const first = openTestTemp({ root, pid: 1, now: 1 })
  const second = openTestTemp({ root, pid: 2, now: 1 })

  first.dispose()

  t.absent(fs.existsSync(first.env.TEMP))
  t.ok(fs.existsSync(second.env.TEMP), 'the other run keeps its folder')
  second.dispose()
  t.absent(fs.existsSync(root))
})
