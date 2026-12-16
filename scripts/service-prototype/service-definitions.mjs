// The service prototype's definitions, one per system: what each system's own per-user service
// mechanism is given so the back end starts at login without the window and comes back after a
// crash. Pure text builders, so a unit test reads them under Node on any platform. Nothing here is
// shipped: install.mjs writes these for a source checkout on a test machine.
//
// The rule every definition carries: restart after a crash only. A stop that was asked for and
// "another back end is already running" end the service until the next login. The back end is started
// with --service, so both exit 0, and each system is given the back end itself, with no wrapper
// script between: a wrapper is what the Task Scheduler ended in place of the back end.

export const SERVICE_NAME = 'mirall-backend-prototype'
export const LAUNCHD_LABEL = 'app.mirall.backend.prototype'
export const SYSTEMD_UNIT = `${SERVICE_NAME}.service`
export const WINDOWS_TASK = 'Mirall Backend Prototype'

// The sidecar build of bare the app ships takes a start with no command line for a spawned worker,
// so the data folder is always named.
export function backendCommand({ bare, entry, dataDir }) {
  return [bare, entry, '--storage', dataDir, '--service']
}

const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
// KeepAlive with SuccessfulExit false: started at load (login), started again after any exit but 0.
// No ProcessType: "Background" throttles the process so far that the back end takes many seconds to
// open its socket, and a stop arriving before then ends it uncleanly.
export function launchdPlist({ command, logFile }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${command.map((arg) => `    <string>${xml(arg)}</string>`).join('\n')}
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

// Restart=on-failure: a crash or a kill restarts it, a clean exit does not.
// The log goes to the journal, which the back end detects and leaves the time stamps to.
export function systemdUnit({ command }) {
  return `[Unit]
Description=Mirall back end (service prototype, not shipped)

[Service]
ExecStart=${command.map(systemdQuote).join(' ')}
Restart=on-failure
RestartSec=5
TimeoutStopSec=30

[Install]
WantedBy=default.target
`
}

// One Windows command-line argument, as the C runtime reads it back: quoted, with backslashes before
// a quote doubled.
const winArg = (text) => `"${String(text).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`

// A task at this user's logon, run as that user with their ordinary rights: a back end started
// elevated or under another account is one the app refuses to use. The user is named by SID, the
// account itself, never by a name from the environment. The Task Scheduler does not start a task again
// when its program crashes, so beside the logon trigger a time trigger repeats every minute (a logon
// trigger's own repetition begins only at a real logon) and a start while the back end runs is
// skipped (IgnoreNew): a crash is recovered within a minute. A stop therefore also disables
// the task, and a start enables it again.
export function windowsTaskXml({ userId, command }) {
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
    <TimeTrigger>
      <Enabled>true</Enabled>
      <StartBoundary>2000-01-01T00:00:00</StartBoundary>
      <Repetition>
        <Interval>PT1M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
    </TimeTrigger>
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
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(command[0])}</Command>
      <Arguments>${xml(command.slice(1).map(winArg).join(' '))}</Arguments>
    </Exec>
  </Actions>
</Task>
`
}

// Where the prototype's own files go for a user, apart from the app's data folder. The back end's own
// log is backend.log in the data folder; launchd also keeps what it prints, which covers a crash
// before that log opens.
export function serviceFiles({ platform, homedir, env = {} }) {
  if (platform === 'darwin') {
    return { definition: `${homedir}/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`, logFile: `${homedir}/Library/Logs/${SERVICE_NAME}.log` }
  }
  if (platform === 'win32') {
    return { definition: `${env.LOCALAPPDATA || `${homedir}\\AppData\\Local`}\\${SERVICE_NAME}\\task.xml`, logFile: null }
  }
  return { definition: `${env.XDG_CONFIG_HOME || `${homedir}/.config`}/systemd/user/${SYSTEMD_UNIT}`, logFile: null }
}
