import test from 'brittle'
import {
  LAUNCHD_LABEL, SYSTEMD_UNIT,
  backendCommand, launchdPlist, systemdUnit, windowsTaskXml, serviceFiles,
} from '../../scripts/service-prototype/service-definitions.mjs'

// The service prototype's definitions: one per system, each started at login, restarted after a
// crash only, and run as the user. Installing a service is checked by hand (the README beside the
// scripts); what is pinned here is the text each system is given.

const COMMAND = backendCommand({ bare: '/repo/bare', entry: '/repo/src/worker/main.js', dataDir: '/home/me/Mirall data' })

test('the back end is always started with its data folder named, as the service', (t) => {
  t.alike(COMMAND, ['/repo/bare', '/repo/src/worker/main.js', '--storage', '/home/me/Mirall data', '--service'],
    'a start with no command line is what a spawned worker looks like; --service makes "already running" a clean exit')
})

test('launchd: started at login, restarted after any exit but a clean one', (t) => {
  const plist = launchdPlist({ command: COMMAND, logFile: '/Users/me/Library/Logs/a&b.log' })
  t.ok(plist.includes(`<string>${LAUNCHD_LABEL}</string>`))
  t.ok(/<key>RunAtLoad<\/key>\s*<true\/>/.test(plist), 'started when the agent loads, which is at login')
  t.ok(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/.test(plist), 'restarted only after an unsuccessful exit')
  t.ok(/<array>\s*<string>\/repo\/bare<\/string>[\s\S]*<string>--service<\/string>\s*<\/array>/.test(plist), 'the back end itself, no wrapper: a stop reaches it directly')
  t.absent(plist.includes('/bin/sh'))
  t.ok(plist.includes('a&amp;b.log'), 'paths are escaped')
  t.absent(/UserName|GroupName/.test(plist), 'a per-user agent: it names no other account')
  t.absent(plist.includes('ProcessType'), 'not throttled as a background process: it serves transfers')
})

test('systemd: a user unit that restarts on failure only', (t) => {
  const unit = systemdUnit({ command: COMMAND })
  t.ok(unit.includes('ExecStart="/repo/bare" "/repo/src/worker/main.js" "--storage" "/home/me/Mirall data" "--service"'), 'each argument quoted')
  t.ok(/^Restart=on-failure$/m.test(unit))
  t.ok(/^WantedBy=default\.target$/m.test(unit), 'started with the user\'s session')
  t.absent(/^User=/m.test(unit), 'a user unit, not a system one')
  t.ok(systemdUnit({ command: ['/a', '100%'] }).includes('"100%%"'), 'a percent sign is not read as a specifier')
})

test('Windows: a task at the user\'s logon, with the user\'s ordinary rights', (t) => {
  const SID = 'S-1-5-21-1004336348-1177238915-682003330-1001'
  const task = windowsTaskXml({ userId: SID, command: ['C:\\repo\\bare.exe', 'C:\\repo\\main.js', '--storage', 'C:\\My data\\', '--service'] })
  t.ok(new RegExp(`<LogonTrigger>[\\s\\S]*<UserId>${SID}</UserId>`).test(task), 'at this user\'s logon, named by SID')
  t.ok(task.includes('<LogonType>InteractiveToken</LogonType>'), 'as the signed-in user')
  t.ok(task.includes('<RunLevel>LeastPrivilege</RunLevel>'), 'not elevated: the app refuses an elevated back end')
  t.ok(/<LogonTrigger>[\s\S]*<Repetition>\s*<Interval>PT1M<\/Interval>/.test(task), 'started again every minute, which is how a crash is recovered')
  t.ok(task.includes('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>'), 'and skipped while the back end runs')
  t.ok(task.includes('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>'), 'never stopped for running long')
  t.ok(task.includes('<Command>C:\\repo\\bare.exe</Command>'), 'the back end itself, so ending the task ends it')
  t.absent(task.includes('cmd.exe'), 'no wrapper script')
  t.ok(task.includes('&quot;C:\\My data\\\\&quot; &quot;--service&quot;'), 'arguments quoted as the C runtime reads them, a trailing backslash doubled')
})

test('the prototype keeps its files apart from the app\'s data folder', (t) => {
  const mac = serviceFiles({ platform: 'darwin', homedir: '/Users/me' })
  t.is(mac.definition, `/Users/me/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`)
  const linux = serviceFiles({ platform: 'linux', homedir: '/home/me', env: {} })
  t.is(linux.definition, `/home/me/.config/systemd/user/${SYSTEMD_UNIT}`)
  const win = serviceFiles({ platform: 'win32', homedir: 'C:\\Users\\me', env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' } })
  t.ok(win.definition.startsWith('C:\\Users\\me\\AppData\\Local\\'))
  for (const files of [mac, linux, win]) t.absent(/Mirall[\\/]app-storage/.test(JSON.stringify(files)))
})
