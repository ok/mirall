import test from 'brittle'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { readDefinition } = require('../../src/main/service-control.js')

// What is installed is read back from the definition file, to compare with what this build would
// write: the Task Scheduler's copy is UTF-16 with a byte order mark, the others plain UTF-8.

test('a stored definition reads back as the text it was written from, in either encoding', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'service-control-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  const text = '<Task>C:\\Program Files\\WindowsApps\\Mirall_1.16.0.0_x64__x\\bare.exe</Task>'
  const utf16 = path.join(dir, 'task.xml')
  fs.writeFileSync(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]))
  t.is(readDefinition(utf16), text)
  const unit = path.join(dir, 'mirall-backend.service')
  fs.writeFileSync(unit, '[Service]\nExecStart="/a"\n')
  t.is(readDefinition(unit), '[Service]\nExecStart="/a"\n')
  t.is(readDefinition(path.join(dir, 'missing')), null, 'nothing installed')
})
