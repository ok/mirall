# Service prototype

Runs Mirall's back end as a per-user service from a source checkout: started at login without the
window, started again after a crash. It exists to find out how each system's service mechanism
behaves before the back end is shipped as a service. **It is not part of the packaged app**, and
nothing installs it except the command below.

| System | Mechanism | Definition |
|---|---|---|
| macOS | launchd agent | `~/Library/LaunchAgents/app.mirall.backend.prototype.plist` |
| Linux | systemd user unit | `~/.config/systemd/user/mirall-backend-prototype.service` |
| Windows | scheduled task at logon, not elevated | task "Mirall Backend Prototype" |

Each runs as the signed-in user. A Windows service or a system-wide daemon would run under another
account, and the app uses a back end only when its socket or pipe belongs to exactly this user.

## Install and remove

```
npm install
node scripts/service-prototype/service.mjs install [--storage <data folder>]
node scripts/service-prototype/service.mjs status
node scripts/service-prototype/service.mjs uninstall
```

Without `--storage` the back end opens the desktop app's own data folder, which is what the checks
with the app need. With it, the service runs on a folder of its own and touches nothing else.

The back end does not unlock itself: after login it waits for its key until the app is opened.

## Start, stop, log

| | macOS | Linux | Windows |
|---|---|---|---|
| Stop (stays stopped) | `launchctl kill SIGTERM gui/$(id -u)/app.mirall.backend.prototype` | `systemctl --user stop mirall-backend-prototype` | `schtasks /End /TN "Mirall Backend Prototype"` |
| Start | `launchctl kickstart gui/$(id -u)/app.mirall.backend.prototype` | `systemctl --user start mirall-backend-prototype` | `schtasks /Run /TN "Mirall Backend Prototype"` |
| Log | `~/Library/Logs/mirall-backend-prototype.log` | `journalctl --user -u mirall-backend-prototype` | `%LOCALAPPDATA%\mirall-backend-prototype\backend.log` |

## The restart rule

The service is started again only after a crash. A stop that was asked for (exit 0) and "another
back end is already running" (exit 73) end it until the next login or a start by hand. systemd is
told so directly. launchd and the Task Scheduler restart on any exit code but 0, so there a wrapper
script hands 73 on as 0.

## What to check on each system

One run per system, on a physical machine, with the service installed on the app's data folder:

1. **Starts at login.** Sign out and in again, without opening Mirall: the log shows the back end
   listening and waiting for its key.
2. **The app uses it.** Open Mirall: it shows your spaces, and the log shows the key handed over.
   No second back end process appears.
3. **A crash is recovered.** Kill the back end process: it is started again, and the open app finds
   it and works again.
4. **A stop stays stopped.** Stop it with the command above: it is not started again.
5. **Quitting the app leaves it running.** Quit Mirall: the back end process is still there.
6. **Both at login.** Turn on "Launch at login" in Mirall, sign out and in: note which of the two
   gets the data folder, and what the app shows.

Known before any run on Windows: `schtasks /End` ends the process without asking it to shut down,
so check 4 there also shows whether the back end's data survives that, and whether the task is
started again afterwards.
