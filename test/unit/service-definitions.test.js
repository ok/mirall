import test from 'brittle'
import {
  APP_SERVICE, PROTOTYPE_SERVICE, APPIMAGE_BACKEND_ARG,
  backendCommand, launchdPlist, systemdUnit, windowsTaskXml, serviceFiles,
} from '../../src/shared/core/service-definitions.js'
import { loadConfig } from '../helpers/forge-config.js'

// The login service's definitions: one per system, each started at login, restarted after a crash
// only, and run as the user. Installing a service is checked by hand (scripts/service-prototype/
// README.md); what is pinned here is the text each system is given.

const names = APP_SERVICE
const COMMAND = backendCommand({ launch: ['/repo/bare', '/repo/src/worker/main.js'], dataDir: '/home/me/Mirall data' })

test('the back end is always started with its data folder named, as the service', (t) => {
  t.alike(COMMAND, ['/repo/bare', '/repo/src/worker/main.js', '--storage', '/home/me/Mirall data', '--service'],
    'a start with no command line is what a spawned worker looks like; --service makes "already running" a clean exit')
})

test('launchd: started at login, restarted after any exit but a clean one', (t) => {
  const plist = launchdPlist({ names, command: COMMAND, logFile: '/Users/me/Library/Logs/a&b.log' })
  t.ok(plist.includes(`<string>${names.label}</string>`))
  t.ok(/<key>RunAtLoad<\/key>\s*<true\/>/.test(plist), 'started when the agent loads, which is at login')
  t.ok(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/.test(plist), 'restarted only after an unsuccessful exit')
  t.ok(/<array>\s*<string>\/repo\/bare<\/string>[\s\S]*<string>--service<\/string>\s*<\/array>/.test(plist), 'the back end itself, no wrapper: a stop reaches it directly')
  t.absent(plist.includes('/bin/sh'))
  t.ok(plist.includes('a&amp;b.log'), 'paths are escaped')
  t.absent(/UserName|GroupName/.test(plist), 'a per-user agent: it names no other account')
  t.absent(plist.includes('ProcessType'), 'not throttled as a background process: it serves transfers')
})

test('REGRESSION (FIX-819: macOS listed the login service under the developer\'s name): the launchd agent names the app it belongs to', (t) => {
  const plist = launchdPlist({ names, command: COMMAND, logFile: '/tmp/a.log' })
  const [, bundleId] = /<key>AssociatedBundleIdentifiers<\/key>\s*<string>([^<]*)<\/string>/.exec(plist) ?? []
  t.is(bundleId, loadConfig().packagerConfig.appBundleId, 'the packaged app\'s own identifier, so Login Items shows the entry as the app\'s')
  t.absent(launchdPlist({ names: PROTOTYPE_SERVICE, command: COMMAND, logFile: '/tmp/a.log' }).includes('AssociatedBundleIdentifiers'),
    'a source checkout has no app to belong to')
})

test('systemd: a user unit that restarts on failure only', (t) => {
  const unit = systemdUnit({ names, command: COMMAND })
  t.ok(unit.includes('ExecStart="/repo/bare" "/repo/src/worker/main.js" "--storage" "/home/me/Mirall data" "--service"'), 'each argument quoted')
  t.ok(/^Restart=on-failure$/m.test(unit))
  t.ok(/^WantedBy=default\.target$/m.test(unit), 'started with the user\'s session')
  t.absent(/^User=/m.test(unit), 'a user unit, not a system one')
  t.ok(systemdUnit({ names, command: ['/a', '100%'] }).includes('"100%%"'), 'a percent sign is not read as a specifier')
})

test('REGRESSION (FIX-4: a stop ended the AppImage mount under the back end\'s shutdown): an AppImage unit stops through its runtime', (t) => {
  const command = backendCommand({ launch: ['/home/me/Apps/Mirall.AppImage', APPIMAGE_BACKEND_ARG], dataDir: '/home/me/.config/Mirall' })
  const unit = systemdUnit({ names, command })
  t.ok(/^KillMode=mixed$/m.test(unit), 'the stop goes to the runtime, which hands it on and waits')
  t.ok(unit.includes(`Environment=APPIMAGE_TARGET_DIR=%t/${names.service}`), 'a mount of its own, never the app\'s')
  t.ok(unit.includes(`ExecStopPost=-/bin/sh -c 'fusermount3 -uz "$$0" 2>/dev/null || fusermount -uz "$$0"' %t/${names.service}`),
    'what the runtime leaves mounted is unmounted after every stop and crash')
  const plain = systemdUnit({ names, command: COMMAND })
  t.absent(/KillMode|APPIMAGE_TARGET_DIR|ExecStopPost/.test(plain), 'a back end started directly is stopped as any process')
})

test('Windows: a task at the user\'s logon, with the user\'s ordinary rights', (t) => {
  const SID = 'S-1-5-21-1004336348-1177238915-682003330-1001'
  const task = windowsTaskXml({ names, userId: SID, command: ['C:\\repo\\bare.exe', 'C:\\repo\\main.js', '--storage', 'C:\\My data\\', '--service'] })
  t.ok(new RegExp(`<LogonTrigger>[\\s\\S]*<UserId>${SID}</UserId>`).test(task), 'at this user\'s logon, named by SID')
  t.ok(task.includes('<LogonType>InteractiveToken</LogonType>'), 'as the signed-in user')
  t.ok(task.includes('<RunLevel>LeastPrivilege</RunLevel>'), 'not elevated: the app refuses an elevated back end')
  t.ok(/<TimeTrigger>[\s\S]*<Repetition>\s*<Interval>PT1M<\/Interval>/.test(task), 'started again every minute, which is how a crash is recovered')
  t.ok(task.includes('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>'), 'and skipped while the back end runs')
  t.ok(task.includes('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>'), 'never stopped for running long')
  t.ok(task.includes('<Command>C:\\repo\\bare.exe</Command>'), 'the back end itself, so ending the task ends it')
  t.absent(task.includes('cmd.exe'), 'no wrapper script')
  t.ok(task.includes('&quot;C:\\My data\\\\&quot; &quot;--service&quot;'), 'arguments quoted as the C runtime reads them, a trailing backslash doubled')
})

test('a service keeps its files apart from the app\'s data folder', (t) => {
  const mac = serviceFiles({ names, platform: 'darwin', homedir: '/Users/me' })
  t.is(mac.definition, `/Users/me/Library/LaunchAgents/${names.label}.plist`)
  const linux = serviceFiles({ names, platform: 'linux', homedir: '/home/me', env: {} })
  t.is(linux.definition, `/home/me/.config/systemd/user/${names.unit}`)
  const win = serviceFiles({ names, platform: 'win32', homedir: 'C:\\Users\\me', env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' } })
  t.ok(win.definition.startsWith('C:\\Users\\me\\AppData\\Local\\'))
  for (const files of [mac, linux, win]) t.absent(/Mirall[\\/]app-storage/.test(JSON.stringify(files)))
})

test('the app\'s service and the prototype never share a name, so both can sit on one machine', (t) => {
  for (const key of ['service', 'label', 'unit', 'task']) t.not(APP_SERVICE[key], PROTOTYPE_SERVICE[key], key)
  t.ok(systemdUnit({ names: PROTOTYPE_SERVICE, command: COMMAND }).includes('not shipped'), 'the prototype says what it is')
  t.absent(systemdUnit({ names, command: COMMAND }).includes('prototype'))
})
