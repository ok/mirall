// The service prototype's definitions, one per system: what each system's own per-user service
// mechanism is given so the back end starts at login without the window and comes back after a
// crash. Pure text builders, so a unit test reads them under Node on any platform. Nothing here is
// shipped: install.mjs writes these for a source checkout on a test machine.
//
// The rule every definition carries: restart after a crash only. A stop that was asked for (exit 0)
// and "another back end is already running" (exit 73) end the service until the next login. systemd
// expresses that itself; launchd and the Task Scheduler restart on any exit code but 0, so there a
// wrapper script turns 73 into 0.
import { WORKER_EXIT_ALREADY_RUNNING } from '../../src/shared/contract/exit-codes.js'

export const SERVICE_NAME = 'mirall-backend-prototype'
export const LAUNCHD_LABEL = 'app.mirall.backend.prototype'
export const SYSTEMD_UNIT = `${SERVICE_NAME}.service`
export const WINDOWS_TASK = 'Mirall Backend Prototype'

// The sidecar build of bare the app ships takes a start with no command line for a spawned worker,
// so the data folder is always named.
export function backendCommand({ bare, entry, dataDir }) {
  return [bare, entry, '--storage', dataDir]
}

const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const shQuote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`

// Runs the back end as a child and hands a TERM, INT or HUP on to it, so launchd's stop is the clean
// shutdown; a `wait` cut short by the signal is waited again for the back end's own exit code.
export function posixWrapper(command) {
  return `#!/bin/sh
${command.map(shQuote).join(' ')} &
child=$!
stopping=0
trap 'stopping=1; kill -TERM "$child" 2>/dev/null' TERM INT HUP
wait "$child"
code=$?
if [ "$stopping" = 1 ]; then
  wait "$child"
  code=$?
fi
if [ "$code" -eq ${WORKER_EXIT_ALREADY_RUNNING} ]; then exit 0; fi
exit "$code"
`
}

// KeepAlive with SuccessfulExit false: started at load (login), started again after any exit but 0.
// No ProcessType: "Background" throttles the process so far that the back end takes many seconds to
// open its socket, and a stop arriving before then ends it uncleanly.
export function launchdPlist({ wrapper, logFile }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${xml(wrapper)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ExitTimeOut</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${xml(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(logFile)}</string>
</dict>
</plist>
`
}

const systemdQuote = (text) => `"${String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`

// Restart=on-failure with 73 counted as success: a crash or a kill restarts it, exit 0 and 73 do not.
// The log goes to the journal, which the back end detects and leaves the time stamps to.
export function systemdUnit({ command }) {
  return `[Unit]
Description=Mirall back end (service prototype, not shipped)

[Service]
ExecStart=${command.map(systemdQuote).join(' ')}
Restart=on-failure
RestartSec=5
SuccessExitStatus=${WORKER_EXIT_ALREADY_RUNNING}
TimeoutStopSec=30

[Install]
WantedBy=default.target
`
}

const cmdQuote = (text) => `"${String(text).replace(/%/g, '%%')}"`

export function windowsWrapper({ command, logFile }) {
  return `@echo off\r
${command.map(cmdQuote).join(' ')} >> ${cmdQuote(logFile)} 2>&1\r
if %ERRORLEVEL% EQU ${WORKER_EXIT_ALREADY_RUNNING} exit /b 0\r
exit /b %ERRORLEVEL%\r
`
}

// A task at this user's logon, run as that user with their ordinary rights: a back end started
// elevated or under another account is one the app refuses to use. Restarted up to three times a
// minute apart when its action ends with a failure.
export function windowsTaskXml({ userId, wrapper }) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Mirall back end (service prototype, not shipped)</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xml(userId)}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xml(userId)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Hidden>true</Hidden>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>cmd.exe</Command>
      <Arguments>/c "${xml(wrapper)}"</Arguments>
    </Exec>
  </Actions>
</Task>
`
}

// Where the prototype's own files go for a user, apart from the app's data folder.
export function serviceFiles({ platform, homedir, env = {} }) {
  if (platform === 'darwin') {
    return {
      definition: `${homedir}/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`,
      wrapper: `${homedir}/Library/Application Support/${SERVICE_NAME}/run.sh`,
      logFile: `${homedir}/Library/Logs/${SERVICE_NAME}.log`,
    }
  }
  if (platform === 'win32') {
    const base = `${env.LOCALAPPDATA || `${homedir}\\AppData\\Local`}\\${SERVICE_NAME}`
    return { definition: `${base}\\task.xml`, wrapper: `${base}\\run.cmd`, logFile: `${base}\\backend.log` }
  }
  return { definition: `${env.XDG_CONFIG_HOME || `${homedir}/.config`}/systemd/user/${SYSTEMD_UNIT}`, wrapper: null, logFile: null }
}
