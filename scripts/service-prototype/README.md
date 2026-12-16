# Service prototype

Runs Mirall's back end as a per-user service from a source checkout: started at login without the
window, started again after a crash. It exists to find out how each system's service mechanism
behaves before the back end is shipped as a service. **It is not part of the packaged app**, and
nothing installs it except the command below. It writes the app's own definitions and uses the
app's own mechanics (`src/shared/core/service-definitions.js`, `src/main/service-control.js`) under
names of its own, so it sits beside an installed app's service without touching it.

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
| Stop (stays stopped) | `launchctl kill SIGTERM gui/$(id -u)/app.mirall.backend.prototype` | `systemctl --user stop mirall-backend-prototype` | `schtasks /Change /TN "Mirall Backend Prototype" /DISABLE`, then `schtasks /End /TN "Mirall Backend Prototype"` |
| Start | `launchctl kickstart gui/$(id -u)/app.mirall.backend.prototype` | `systemctl --user start mirall-backend-prototype` | `schtasks /Change /TN "Mirall Backend Prototype" /ENABLE`, then `schtasks /Run /TN "Mirall Backend Prototype"` |
| Log | `backend.log` in the data folder; what it prints before that opens: `~/Library/Logs/mirall-backend-prototype.log` | `backend.log` in the data folder; `journalctl --user -u mirall-backend-prototype` | `backend.log` in the data folder |

## The restart rule

The service is started again only after a crash. A stop that was asked for and "another back end is
already running" end it until the next login or a start by hand. The back end is started with
`--service`, so both exit 0, and each system is given the back end itself: there is no wrapper
script, which on Windows was what `schtasks /End` ended in place of the back end. The Task
Scheduler does not start a crashed program again, so on Windows the task repeats every minute and
skips a start while the back end runs; stopping it there disables the task as well.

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

Checks 2-5 run in the beta rig on Windows and Linux; the login checks (1 and 6) and every check on
macOS are run by hand.

## What the runs showed

### 2026-12-16, macOS, with the app

Run at `160150e8` on a physical Mac, with the service on a scratch data folder (`--storage`) and
the app started on the same folder (`npm start -- --storage <folder>`). Check 6 waits for a
packaged build.

| Check | macOS (launchd) |
|---|---|
| 1. Starts at login | yes; after a sign-out and sign-in, without the app, it listens and waits for its key |
| Starts on install, writes `backend.log` | yes; the log is owner-only |
| A second start: `--service` exits 0, without it 73 | yes |
| 2. The app uses it | yes; no second back end; the store is opened only once the app has handed over the key |
| 3. A crash is recovered | yes, in under a second, started by launchd; the app finds it again and it is unlocked |
| 4. A stop stays stopped | yes, a clean shutdown in 1 s, exit code 0; not started again |
| 5. Quitting the app leaves it running | yes, quit the way Cmd-Q does |

An ordinary unlock writes no line to `backend.log`, so the handover was read from the back end
having the store open. After the kill, the app reported the back end as exited with code 0.

### 2026-12-16, without wrappers

Run on a scratch data folder, over SSH, without the app (checks 2 and 5 need it, and are not run).
The service starts the back end itself with `--service`. Linux at `64a25462`, Windows at `89d79813`.

| Check | Linux (systemd, atlas) | Windows (Task Scheduler, windy) |
|---|---|---|
| Starts on install, writes `backend.log` | yes | yes; the data folder gets the owner-and-SYSTEM ACL |
| 3. A crash is recovered | yes, after 5 s | yes, after 20 s, by the task repeating every minute; still one back end a minute later |
| 4. A stop stays stopped | yes, a clean shutdown | yes, with the task disabled, then ended; `schtasks /End` kills the back end, so it is no clean shutdown |
| A second start: `--service` exits 0, without it 73 | yes | yes |
| Installs over SSH | yes | yes, with the account named by SID |

On Windows, the restart on failure the task first relied on never started a killed back end again,
with the wrapper or without it. A logon trigger's own repetition begins only at a real logon, so the
repetition is on a time trigger.

### 2026-12-10, with wrappers

Run on 2026-12-10 at `d20b6324`, with the service on a data folder of its own (`--storage`) and the
app started on the same folder. Checks 1 and 6 need a sign-out and are not run yet; macOS is not run
at all.

| Check | Linux (systemd) | Windows (Task Scheduler) |
|---|---|---|
| 2. The app uses it | yes | yes |
| 3. A crash is recovered | yes, after 5 s; the app works again | **no**: not started again within 75 s |
| 4. A stop stays stopped | yes | **no**: the back end keeps running |
| 5. Quitting the app leaves it running | yes | yes (the app was ended by force) |

What is wrong on Windows:

- **A kill is not followed by a restart.** The task returns to "Ready" and stays there, although its
  definition asks for a restart after a minute. The open app starts a back end of its own instead.
- **`schtasks /End` ends only the wrapper script.** The back end it started keeps running and keeps
  the data folder, so the stop does nothing, and a later start ends at once as "already running".
- **Installing over SSH fails.** The account name is built from `USERDOMAIN`, which is the workgroup
  in an SSH session, not the computer name, and the task cannot be created.

Seen on both:

- **When the service's back end goes away, the open app starts its own.** A service start that comes
  later finds the folder taken and ends, as the restart rule intends.
- **On Linux, a stop while the app is attached is not clean.** It uses up the whole shutdown budget
  and closes with sessions still open; without the app attached it closes in under two seconds.
