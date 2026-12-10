import test from 'brittle'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import {
  LAUNCHD_LABEL, SYSTEMD_UNIT,
  backendCommand, posixWrapper, launchdPlist, systemdUnit, windowsWrapper, windowsTaskXml, serviceFiles,
} from '../../scripts/service-prototype/service-definitions.mjs'

// The service prototype's definitions: one per system, each started at login, restarted after a
// crash only, and run as the user. Installing a service is checked by hand (the README beside the
// scripts); what is pinned here is the text each system is given.

const COMMAND = backendCommand({ bare: '/repo/bare', entry: '/repo/src/worker/main.js', dataDir: '/home/me/Mirall data' })

test('the back end is always started with its data folder named', (t) => {
  t.alike(COMMAND, ['/repo/bare', '/repo/src/worker/main.js', '--storage', '/home/me/Mirall data'],
    'a start with no command line is what a spawned worker looks like')
})

test('launchd: started at login, restarted after any exit but a clean one', (t) => {
  const plist = launchdPlist({ wrapper: '/Users/me/Library/Application Support/x/run.sh', logFile: '/Users/me/Library/Logs/a&b.log' })
  t.ok(plist.includes(`<string>${LAUNCHD_LABEL}</string>`))
  t.ok(/<key>RunAtLoad<\/key>\s*<true\/>/.test(plist), 'started when the agent loads, which is at login')
  t.ok(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/.test(plist), 'restarted only after an unsuccessful exit')
  t.ok(plist.includes('<string>/bin/sh</string>') && plist.includes('/run.sh</string>'), 'through the wrapper that makes exit 73 a clean one')
  t.ok(plist.includes('a&amp;b.log'), 'paths are escaped')
  t.absent(/UserName|GroupName/.test(plist), 'a per-user agent: it names no other account')
  t.absent(plist.includes('ProcessType'), 'not throttled as a background process: it serves transfers')
})

test('systemd: a user unit that restarts on failure and counts "already running" as success', (t) => {
  const unit = systemdUnit({ command: COMMAND })
  t.ok(unit.includes('ExecStart="/repo/bare" "/repo/src/worker/main.js" "--storage" "/home/me/Mirall data"'), 'each argument quoted')
  t.ok(/^Restart=on-failure$/m.test(unit))
  t.ok(/^SuccessExitStatus=73$/m.test(unit), 'exit 73 does not restart it')
  t.ok(/^WantedBy=default\.target$/m.test(unit), 'started with the user\'s session')
  t.absent(/^User=/m.test(unit), 'a user unit, not a system one')
  t.ok(systemdUnit({ command: ['/a', '100%'] }).includes('"100%%"'), 'a percent sign is not read as a specifier')
})

test('Windows: a task at the user\'s logon, with the user\'s ordinary rights', (t) => {
  const task = windowsTaskXml({ userId: 'DESK\\me', wrapper: 'C:\\Users\\me\\AppData\\Local\\x\\run.cmd' })
  t.ok(/<LogonTrigger>[\s\S]*<UserId>DESK\\me<\/UserId>/.test(task), 'at this user\'s logon')
  t.ok(task.includes('<LogonType>InteractiveToken</LogonType>'), 'as the signed-in user')
  t.ok(task.includes('<RunLevel>LeastPrivilege</RunLevel>'), 'not elevated: the app refuses an elevated back end')
  t.ok(/<RestartOnFailure>[\s\S]*<Count>3<\/Count>/.test(task))
  t.ok(task.includes('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>'), 'never stopped for running long')

  const wrapper = windowsWrapper({ command: ['C:\\repo\\bare.exe', 'C:\\repo\\main.js', '--storage', 'C:\\data'], logFile: 'C:\\x\\backend.log' })
  t.ok(wrapper.includes('if %ERRORLEVEL% EQU 73 exit /b 0'), 'exit 73 is handed on as a clean exit')
  t.ok(wrapper.includes('exit /b %ERRORLEVEL%'), 'every other code is handed on as it is')
})

test('the prototype keeps its files apart from the app\'s data folder', (t) => {
  const mac = serviceFiles({ platform: 'darwin', homedir: '/Users/me' })
  t.is(mac.definition, `/Users/me/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`)
  const linux = serviceFiles({ platform: 'linux', homedir: '/home/me', env: {} })
  t.is(linux.definition, `/home/me/.config/systemd/user/${SYSTEMD_UNIT}`)
  t.is(linux.wrapper, null, 'systemd needs no wrapper')
  const win = serviceFiles({ platform: 'win32', homedir: 'C:\\Users\\me', env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' } })
  t.ok(win.wrapper.startsWith('C:\\Users\\me\\AppData\\Local\\'))
  for (const files of [mac, linux, win]) t.absent(/Mirall[\\/]app-storage/.test(JSON.stringify(files)))
})

// The wrapper is run for real: it is the piece launchd's restart rule and clean stop both rest on.
function runWrapper(t, script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'service-wrapper-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'run.sh')
  fs.writeFileSync(file, posixWrapper(['/bin/sh', '-c', script]), { mode: 0o755 })
  const child = spawn('/bin/sh', [file], { stdio: 'ignore' })
  return { child, exited: new Promise((resolve) => child.once('exit', (code, signal) => resolve(code ?? signal))) }
}

const posix = { skip: process.platform === 'win32' }

test('the wrapper hands on the back end\'s exit code, except 73, which it makes a clean exit', posix, async (t) => {
  t.is(await runWrapper(t, 'exit 0').exited, 0)
  t.is(await runWrapper(t, 'exit 73').exited, 0, 'already running: nothing to restart')
  t.is(await runWrapper(t, 'exit 75').exited, 75, 'a failed boot stays a failure')
  t.is(await runWrapper(t, 'kill -KILL $$').exited, 137, 'a killed back end is a failure, so it is started again')
})

test('the wrapper passes a stop on to the back end and reports how the back end ended', posix, async (t) => {
  const { child, exited } = runWrapper(t, 'trap "exit 0" TERM; while :; do sleep 0.05; done')
  await new Promise((resolve) => setTimeout(resolve, 300))
  child.kill('SIGTERM')
  t.is(await exited, 0, 'the back end shut down cleanly, so the service is not restarted')
})
