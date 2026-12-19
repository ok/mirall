// The login service's definitions, one per system: what each system's own per-user service
// mechanism is given so the back end starts at login without the window and comes back after a
// crash. Pure text builders, so a unit test reads them under Node on any platform. The app installs
// them for itself (src/main/backend-service.js) and the prototype for a source checkout
// (scripts/service-prototype/service.mjs), each under its own names (ServiceNames).
//
// The rule every definition carries: restart after a crash only. A stop that was asked for and
// "another back end is already running" end the service until the next login. The back end is started
// with --service, so both exit 0, and each system is given the back end itself, with no wrapper
// script between: a wrapper is what the Task Scheduler ended in place of the back end.

/**
 * @typedef {{ service: string, label: string, unit: string, task: string, description: string, bundleId?: string }} ServiceNames
 */

/** @param {string} service @param {string} label @param {string} task @param {string} description @returns {ServiceNames} */
const names = (service, label, task, description) => ({ service, label, unit: `${service}.service`, task, description })

/** The installed app's service. `bundleId` is the macOS app's identifier (appBundleId, forge.config.js). */
export const APP_SERVICE = { ...names('mirall-backend', 'app.mirall.backend', 'Mirall Back End', 'Mirall back end'), bundleId: 'com.mirall.app' }
/** A source checkout's, beside it on a test machine. */
export const PROTOTYPE_SERVICE = names('mirall-backend-prototype', 'app.mirall.backend.prototype', 'Mirall Backend Prototype',
  'Mirall back end (service prototype, not shipped)')

// An AppImage's first argument that makes its launcher (resources/linux/AppRun) start the bundled
// back end instead of the app.
export const APPIMAGE_BACKEND_ARG = '--backend-service'

// The data folder is always named, so the service and the app it serves agree on it whatever the
// environment the service manager starts the back end in.
/** @param {{ launch: string[], dataDir: string }} input */
export function backendCommand({ launch, dataDir }) {
  return [...launch, '--storage', dataDir, '--service']
}

const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
// KeepAlive with SuccessfulExit false: started at load (login), started again after any exit but 0.
// No ProcessType: "Background" throttles the process so far that the back end takes many seconds to
// open its socket, and a stop arriving before then ends it uncleanly.
// AssociatedBundleIdentifiers names the app the agent belongs to: without it, Login Items in System
// Settings lists the agent under the signing certificate's name, apart from the app.
/** @param {{ names: ServiceNames, command: string[], logFile: string }} input */
export function launchdPlist({ names, command, logFile }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(names.label)}</string>
${names.bundleId ? `  <key>AssociatedBundleIdentifiers</key>\n  <string>${xml(names.bundleId)}</string>\n` : ''}  <key>ProgramArguments</key>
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

// An AppImage's back end runs from the image's FUSE mount, whose process belongs to the unit. The
// mount gets a path of its own, so the service never runs from a mount the app started and outlives
// it. A stop goes to the AppImage runtime alone, which hands it to the launcher, which waits for
// the back end's shutdown: sent to every process at once it ended the mount under that shutdown. The
// runtime leaves its mount behind when it exits, so every stop and crash ends with an unmount.
/** @param {string} service */
const appImageLines = (service) => `Environment=APPIMAGE_TARGET_DIR=%t/${service}
KillMode=mixed
ExecStopPost=-/bin/sh -c 'fusermount3 -uz "$$0" 2>/dev/null || fusermount -uz "$$0"' %t/${service}
`

// Restart=on-failure: a crash or a kill restarts it, a clean exit does not.
// The log goes to the journal, which the back end detects and leaves the time stamps to.
/** @param {{ names: ServiceNames, command: string[] }} input */
export function systemdUnit({ names, command }) {
  return `[Unit]
Description=${names.description}

[Service]
ExecStart=${command.map(systemdQuote).join(' ')}
${command[1] === APPIMAGE_BACKEND_ARG ? appImageLines(names.service) : ''}Restart=on-failure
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
/** @param {{ names: ServiceNames, userId: string, command: string[] }} input */
export function windowsTaskXml({ names, userId, command }) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xml(names.description)}</Description>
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

// Where a service's own files go for a user, apart from the data folder. The back end's own log is
// backend.log in the data folder; launchd also keeps what it prints, which covers a crash before
// that log opens. The Task Scheduler keeps its task itself: the file is the copy it was created
// from, which says what is installed.
/** @param {{ names: ServiceNames, platform: string, homedir: string, env?: Record<string, string | undefined> }} input */
export function serviceFiles({ names, platform, homedir, env = {} }) {
  if (platform === 'darwin') {
    return { definition: `${homedir}/Library/LaunchAgents/${names.label}.plist`, logFile: `${homedir}/Library/Logs/${names.service}.log` }
  }
  if (platform === 'win32') {
    return { definition: `${env.LOCALAPPDATA || `${homedir}\\AppData\\Local`}\\${names.service}\\task.xml`, logFile: null }
  }
  return { definition: `${env.XDG_CONFIG_HOME || `${homedir}/.config`}/systemd/user/${names.unit}`, logFile: null }
}
