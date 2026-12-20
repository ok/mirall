import test from 'brittle'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { readDefinition, holdService, resumeService, definitionRecord } = require('../../src/main/service-control.js')
const { APP_SERVICE, systemdUnit, launchdPlist } = require('../../src/shared/core/service-definitions.js')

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

// Holding the service off is the system's own switch, on every system: told first, so nothing starts
// the service again while its back end shuts down, and undone before the start.
const names = { label: 'app.mirall.test', unit: 'mirall-test.service', task: 'Mirall Test' }

async function asked(step, platform, reply = () => null) {
  const calls = []
  const ask = async (file, args) => { calls.push([path.basename(file).replace(/\.exe$/i, ''), ...args].join(' ')); return reply(args) }
  const before = process.env.SystemRoot
  process.env.SystemRoot = 'C:\\Windows'
  try { await step({ names, platform, ask, beforeStop: async () => { calls.push('ask the back end') } }) } finally { if (before === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = before }
  return calls.map((line) => line.replace(/gui\/-?\d+/, 'gui/UID').replace(/C:\\Windows\\System32\\/i, ''))
}

test('a held service is told to stay off before its back end is asked to stop, and allowed again before it is started', async (t) => {
  t.alike((await asked(holdService, 'linux')), ['systemctl --user disable mirall-test.service', 'ask the back end', 'systemctl --user stop mirall-test.service'])
  t.alike((await asked(resumeService, 'linux')), ['systemctl --user enable mirall-test.service', 'systemctl --user start mirall-test.service'])

  const held = await asked(holdService, 'darwin')
  t.alike(held.slice(0, 4), ['launchctl disable gui/UID/app.mirall.test', 'ask the back end', 'launchctl bootout gui/UID/app.mirall.test', 'launchctl print gui/UID/app.mirall.test'])
  const resumed = await asked(resumeService, 'darwin', (args) => (args[0] === 'bootstrap' ? '' : null))
  t.is(resumed[0], 'launchctl enable gui/UID/app.mirall.test')
  t.ok(resumed[1].startsWith('launchctl bootstrap gui/UID '))
  t.is(resumed.length, 2, 'a service the bootstrap loaded starts from it')

  t.alike((await asked(holdService, 'win32')).map((l) => l.split('\\').pop()), ['schtasks /Change /TN Mirall Test /DISABLE', 'ask the back end', 'schtasks /End /TN Mirall Test'])
  t.alike((await asked(resumeService, 'win32')).map((l) => l.split('\\').pop()), ['schtasks /Change /TN Mirall Test /ENABLE', 'schtasks /Run /TN Mirall Test'])
})

// A service whose back end ended cleanly stays loaded and is not restarted by the system: a second
// bootstrap fails, and the start that resuming promises is a kickstart of the loaded job.
test('REGRESSION (FIX-SERVICE-RESUME): a loaded service whose back end stopped is kickstarted', async (t) => {
  const resumed = await asked(resumeService, 'darwin')
  t.ok(resumed[1].startsWith('launchctl bootstrap gui/UID '))
  t.is(resumed[2], 'launchctl kickstart gui/UID/app.mirall.test')
})

// The command line installs the service from this record alone (cli/src/service.rs reads these
// fields), so it holds the text the app itself would install and the place it goes.
test('the record for the command line names the system, the service, the file and the text the app would install', (t) => {
  const command = ['/opt/Mirall/bare', '/opt/Mirall/main.js', '--service']
  const linux = definitionRecord({ names: APP_SERVICE, command, platform: 'linux' })
  t.alike(Object.keys(linux).sort(), ['file', 'label', 'system', 'task', 'text', 'unit', 'v'])
  t.is(linux.v, 1)
  t.is(linux.system, 'linux')
  t.is(linux.unit, 'mirall-backend.service')
  t.is(linux.text, systemdUnit({ names: APP_SERVICE, command }))
  t.ok(path.isAbsolute(linux.file) && linux.file.endsWith('mirall-backend.service'))

  const mac = definitionRecord({ names: APP_SERVICE, command, platform: 'darwin' })
  t.is(mac.label, 'app.mirall.backend')
  t.ok(mac.file.endsWith('app.mirall.backend.plist'))
  t.ok(mac.text.startsWith(launchdPlist({ names: APP_SERVICE, command, logFile: '' }).split('<key>StandardOutPath')[0].slice(0, 200)))
})
