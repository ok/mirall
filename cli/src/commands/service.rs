use super::list;
use crate::ctx::Ctx;
use crate::failure::Failure;
use crate::ops;
use crate::output::{lines, Output};
use crate::service::{self, Definition, State};
use serde_json::json;
use std::time::Duration;

#[derive(clap::Subcommand)]
pub enum Command {
    /// Turn the login service on: Mirall then shares without its window, from sign-in on
    On,
    /// Turn the login service off and remove it
    Off,
    /// Start the service, also after `service stop` held it off
    Start,
    /// Stop the service and keep it stopped, at sign-in too, until `service start` or until Mirall is opened
    Stop,
    /// Restart the back end the service runs
    Restart {
        /// Do not ask while transfers are moving
        #[arg(long)]
        force: bool,
    },
    /// Whether the service is on, running or held off
    Status,
}

const LOOKS: u32 = 40;
const LOOK: Duration = Duration::from_millis(250);

fn installed(ctx: &Ctx) -> Result<Definition, Failure> {
    let definition = service::need(&ctx.data_dir)?;
    match service::state_of(Some(&definition)) {
        State::On => Ok(definition),
        _ => Err(Failure::failed("The service is off. Turn it on with: mirall service on")),
    }
}

fn reachable(ctx: &mut Ctx) -> bool {
    let wait = ctx.wait.take();
    let there = ctx.greeting().is_ok();
    ctx.wait = wait;
    there
}

// A service started beside a back end the app runs would end at once, and nothing would share after
// the app quits. The app hands its own over; this command cannot.
fn no_other_back_end(ctx: &mut Ctx) -> Result<(), Failure> {
    let wait = ctx.wait.take();
    let greeting = ctx.greeting();
    ctx.wait = wait;
    match greeting {
        Err(Failure::NotRunning { .. }) => Ok(()),
        Err(failure) => Err(failure),
        Ok(_) => Err(Failure::failed("Mirall is already running here, so nothing was changed. Turn the service on in Mirall under Settings → General, or quit Mirall and run this again.")),
    }
}

// Asks the back end to shut down and waits for it to be gone.
fn shut_down(ctx: &mut Ctx) {
    if ctx.call_locked_too(&ops::SHUTDOWN, json!({})).is_err() {
        return;
    }
    for _ in 0..LOOKS {
        ctx.disconnect();
        if !reachable(ctx) {
            return;
        }
        ctx.runner.pause(LOOK);
    }
}

fn comes_up(ctx: &mut Ctx) -> bool {
    for _ in 0..LOOKS {
        ctx.disconnect();
        if reachable(ctx) {
            return true;
        }
        ctx.runner.pause(LOOK);
    }
    false
}

fn transfers_moving(ctx: &mut Ctx) -> bool {
    let Ok(spaces) = ctx.call(&ops::TRANSFERS_LIST, json!({})) else { return false };
    list(&spaces).iter().any(|space| !list(&space["serving"]).is_empty() || list(&space["downloads"]).iter().any(|d| d["file"]["status"] == "downloading"))
}

pub fn restart(ctx: &mut Ctx, force: bool) -> Result<(), Failure> {
    let definition = installed(ctx)?;
    if !service::running(&definition, ctx.runner.as_mut()) {
        if reachable(ctx) {
            return Err(Failure::failed("The app runs Mirall's back end, not the service. Restart Mirall from the app."));
        }
        service::release(&definition, ctx.runner.as_mut());
        return service::start(&definition, ctx.runner.as_mut());
    }
    if transfers_moving(ctx) {
        ctx.confirm("Transfers are moving and a restart interrupts them. Restart now?", force, "--force")?;
    }
    shut_down(ctx);
    ctx.disconnect();
    service::stop(&definition, ctx.runner.as_mut());
    service::start(&definition, ctx.runner.as_mut())
}

fn key_note(ctx: &mut Ctx) -> &'static str {
    match ctx.greeting() {
        Ok(greeting) if greeting.identity["code"] == "IDENTITY_AWAITING_KEY" => " Its back end is waiting for its key: open Mirall once to hand it over.",
        Ok(greeting) if greeting.locked() => " Its back end is locked: open Mirall to recover.",
        _ => "",
    }
}

pub fn run(ctx: &mut Ctx, command: Command) -> Result<Output, Failure> {
    match command {
        Command::On => {
            let definition = service::need(&ctx.data_dir)?;
            if !service::running(&definition, ctx.runner.as_mut()) {
                no_other_back_end(ctx)?;
            }
            service::install(&definition, ctx.runner.as_mut())?;
            let up = comes_up(ctx);
            let note = if up { key_note(ctx) } else { " Its back end has not answered yet: see mirall status." };
            Ok(Output::new(json!({ "state": "on", "answering": up }), format!("The service is on.{note}")))
        }
        Command::Off => {
            let definition = service::need(&ctx.data_dir)?;
            let was_on = service::state_of(Some(&definition)) == State::On;
            let mut key_removed = false;
            // The app's own back end removes the key too, and keeps running: only the service's stops.
            if was_on && reachable(ctx) {
                let serving = service::running(&definition, ctx.runner.as_mut());
                key_removed = ctx.call_locked_too(&ops::IDENTITY_FORGET_KEY, json!({})).is_ok_and(|answer| answer["removed"] == true);
                if serving {
                    shut_down(ctx);
                }
                ctx.disconnect();
            }
            service::remove(&definition, ctx.runner.as_mut())?;
            let said = match (was_on, key_removed) {
                (false, _) => "The service is already off.",
                (true, true) => "The service is off.",
                (true, false) => "The service is off. The key the service used stays stored on this computer; to remove it, turn the service on and off again in Mirall's settings.",
            };
            Ok(Output::new(json!({ "state": "off", "keyRemoved": key_removed }), said))
        }
        Command::Start => {
            let definition = installed(ctx)?;
            if service::running(&definition, ctx.runner.as_mut()) {
                return Ok(Output::new(json!({ "state": "on", "running": true }), "The service is already running."));
            }
            service::release(&definition, ctx.runner.as_mut());
            service::start(&definition, ctx.runner.as_mut())?;
            Ok(Output::new(json!({ "state": "on", "running": true }), "Started the service."))
        }
        Command::Stop => {
            let definition = installed(ctx)?;
            let serving = service::running(&definition, ctx.runner.as_mut()) && reachable(ctx);
            service::hold(&definition, ctx.runner.as_mut());
            if serving {
                shut_down(ctx);
                ctx.disconnect();
            }
            service::stop(&definition, ctx.runner.as_mut());
            Ok(Output::new(
                json!({ "state": "on", "running": false, "heldOff": true }),
                "Stopped the service. It stays stopped, at sign-in too, until mirall service start or until Mirall is opened; a Mirall that is open starts it again.",
            ))
        }
        Command::Restart { force } => {
            restart(ctx, force)?;
            Ok(Output::new(json!({ "restarted": true }), "Restarted the service."))
        }
        Command::Status => {
            let definition = service::read(&ctx.data_dir);
            let state = service::state_of(definition.as_ref());
            let (running, held) = match (&definition, state) {
                (Some(definition), State::On) => (service::running(definition, ctx.runner.as_mut()), service::held(definition, ctx.runner.as_mut())),
                _ => (false, false),
            };
            let word = match state {
                State::Unavailable => "unavailable",
                State::Off => "off",
                State::On => "on",
            };
            let said = lines(&[
                ("Service", match state {
                    State::Unavailable => "not set up on this computer (open Mirall once)".to_string(),
                    State::Off => "off".to_string(),
                    State::On => "on".to_string(),
                }),
                ("Running", if running { "yes" } else { "no" }.to_string()),
                ("Held off", if held { "yes, until mirall service start or until Mirall is opened" } else { "no" }.to_string()),
            ]);
            Ok(Output::new(json!({ "state": word, "running": running, "heldOff": held }), said))
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::{run, Command};
    use crate::failure::Failure;
    use crate::output::Output;
    use crate::commands::backup;
    use crate::service::DEFINITION_FILE;
    use crate::testing::{ctx_with, open_identity, Script, Shared};
    use serde_json::{json, Value};
    use std::cell::RefCell;
    use std::fs;
    use std::path::PathBuf;
    use std::rc::Rc;

    const MAC: bool = cfg!(target_os = "macos");

    struct Rig {
        dir: PathBuf,
        file: PathBuf,
        script: Shared,
    }

    impl Drop for Rig {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    // A data folder holding the definition the app leaves, the service installed or not, and the
    // system's tools answering as for a running or a stopped service.
    fn rig(name: &str, installed: bool, running: bool, exchange: Value) -> Rig {
        let dir = std::env::temp_dir().join(format!("mirall-service-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("installed").join("mirall-backend.service");
        let system = if MAC { "darwin" } else { "linux" };
        let record = json!({ "v": 1, "system": system, "label": "app.mirall.backend", "unit": "mirall-backend.service", "task": "Mirall Back End", "file": file, "text": "the definition" });
        fs::write(dir.join(DEFINITION_FILE), record.to_string()).unwrap();
        if installed {
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, "an older definition").unwrap();
        }
        let state = if MAC { ("launchctl print gui/", "state = running\n") } else { ("systemctl --user is-active", "active\n") };
        let tools = vec![(state.0.to_string(), running.then(|| state.1.to_string()))];
        let script = Rc::new(RefCell::new(Script { exchange: exchange.as_array().cloned().unwrap_or_default().into(), tools, ..Script::default() }));
        Rig { dir, file, script }
    }

    fn play(rig: &Rig, command: Command, interactive: bool) -> Result<Output, Failure> {
        let mut ctx = ctx_with(rig.script.clone(), open_identity(), interactive, false, rig.dir.clone());
        run(&mut ctx, command)
    }

    fn at(rig: &Rig, mac: &str, linux: &str) -> Option<usize> {
        let wanted = if MAC { mac } else { linux };
        rig.script.borrow().ran.iter().position(|line| line.contains(wanted))
    }

    fn unsent(rig: &Rig) -> usize {
        rig.script.borrow().exchange.len()
    }

    #[test]
    fn on_installs_the_definition_the_app_left_and_starts_it() {
        let rig = rig("on", false, false, json!([]));
        rig.script.borrow_mut().absent = 1;
        let output = play(&rig, Command::On, false).unwrap();
        assert_eq!(fs::read_to_string(&rig.file).unwrap(), "the definition");
        assert!(at(&rig, "launchctl bootstrap gui/", "systemctl --user restart mirall-backend.service").is_some());
        assert_eq!(output.result, json!({ "state": "on", "answering": true }));
    }

    // A service started beside the app's back end ends at once, and nothing shares once the app quits.
    #[test]
    fn on_is_refused_while_a_back_end_the_service_does_not_run_is_there() {
        let rig = rig("on-app", false, false, json!([]));
        let failure = play(&rig, Command::On, false).unwrap_err();
        assert!(failure.message().contains("Settings"), "{}", failure.message());
        assert!(!rig.file.exists(), "nothing was installed");
        assert!(at(&rig, "launchctl bootstrap", "systemctl --user restart").is_none());
    }

    #[test]
    fn on_again_while_the_service_runs_installs_the_newest_definition() {
        let rig = rig("on-again", true, true, json!([]));
        play(&rig, Command::On, false).unwrap();
        assert_eq!(fs::read_to_string(&rig.file).unwrap(), "the definition");
    }

    #[test]
    fn with_no_definition_left_by_the_app_nothing_is_installed() {
        let rig = rig("none", false, false, json!([]));
        fs::remove_file(rig.dir.join(DEFINITION_FILE)).unwrap();
        let failure = play(&rig, Command::On, false).unwrap_err();
        assert!(failure.message().contains("Open Mirall once"));
        assert!(rig.script.borrow().ran.is_empty());
        let status = play(&rig, Command::Status, false).unwrap();
        assert_eq!(status.result, json!({ "state": "unavailable", "running": false, "heldOff": false }));
    }

    #[test]
    fn stop_holds_the_service_off_first_then_asks_the_back_end_to_shut_down_then_stops_it() {
        let rig = rig("stop", true, true, json!([{ "op": "shutdown", "answer": {} }]));
        let output = play(&rig, Command::Stop, false).unwrap();
        let hold = at(&rig, "launchctl disable gui/", "systemctl --user disable mirall-backend.service").expect("the hold");
        let stop = at(&rig, "launchctl bootout gui/", "systemctl --user stop mirall-backend.service").expect("the stop");
        assert!(hold < stop);
        assert_eq!(unsent(&rig), 0, "the back end was asked to shut down");
        assert!(rig.file.exists(), "the service stays installed");
        assert_eq!(output.result, json!({ "state": "on", "running": false, "heldOff": true }));
    }

    #[test]
    fn start_lifts_a_hold_before_it_starts_the_service() {
        let rig = rig("start", true, false, json!([]));
        play(&rig, Command::Start, false).unwrap();
        let lift = at(&rig, "launchctl enable gui/", "systemctl --user enable mirall-backend.service").expect("the hold lifted");
        let start = at(&rig, "launchctl bootstrap gui/", "systemctl --user start mirall-backend.service").expect("the start");
        assert!(lift < start);
    }

    #[test]
    fn start_kickstarts_a_macos_service_that_is_still_loaded() {
        if !MAC {
            return;
        }
        let rig = rig("loaded", true, false, json!([]));
        rig.script.borrow_mut().tools.push(("launchctl bootstrap".into(), None));
        play(&rig, Command::Start, false).unwrap();
        let refused = at(&rig, "launchctl bootstrap gui/", "").expect("the bootstrap");
        let kicked = at(&rig, "launchctl kickstart gui/", "").expect("the kickstart");
        assert!(refused < kicked);
        assert!(rig.script.borrow().ran[kicked].ends_with("/app.mirall.backend"));
    }

    #[test]
    fn start_and_stop_refuse_while_the_service_is_off() {
        let rig = rig("off-start", false, false, json!([]));
        for command in [Command::Start, Command::Stop, Command::Restart { force: true }] {
            let failure = play(&rig, command, false).unwrap_err();
            assert!(failure.message().contains("mirall service on"), "{}", failure.message());
        }
        assert!(rig.script.borrow().ran.is_empty());
    }

    #[test]
    fn off_takes_the_key_from_the_service_shuts_it_down_and_removes_the_definition() {
        let rig = rig("off", true, true, json!([{ "op": "identity:forget-key", "answer": { "removed": true } }, { "op": "shutdown", "answer": {} }]));
        let output = play(&rig, Command::Off, false).unwrap();
        assert_eq!(unsent(&rig), 0);
        assert!(!rig.file.exists());
        assert_eq!(output.result, json!({ "state": "off", "keyRemoved": true }));
    }

    // REGRESSION (FIX-SERVICE-OFF-KEY: the app's own back end was never asked to remove the key)
    #[test]
    fn off_has_the_apps_own_back_end_remove_the_key_and_leaves_it_running() {
        let rig = rig("off-app", true, false, json!([{ "op": "identity:forget-key", "answer": { "removed": true } }]));
        let output = play(&rig, Command::Off, false).unwrap();
        assert_eq!(unsent(&rig), 0);
        assert!(!rig.file.exists());
        assert_eq!(output.result, json!({ "state": "off", "keyRemoved": true }));
        assert_eq!(output.text, "The service is off.");
    }

    #[test]
    fn off_says_so_when_the_key_stays() {
        let kept = rig("off-kept", true, true, json!([{ "op": "identity:forget-key", "answer": { "removed": false } }, { "op": "shutdown", "answer": {} }]));
        let unreachable = rig("off-alone", true, false, json!([]));
        unreachable.script.borrow_mut().absent = usize::MAX;
        for rig in [kept, unreachable] {
            let output = play(&rig, Command::Off, false).unwrap();
            assert_eq!(unsent(&rig), 0);
            assert!(!rig.file.exists());
            assert_eq!(output.result, json!({ "state": "off", "keyRemoved": false }));
            assert!(output.text.contains("stays stored"), "{}", output.text);
        }
    }

    // REGRESSION (FIX-SERVICE-OFF-KEY: a service that was never on was said to have left a key)
    #[test]
    fn off_while_the_service_is_off_asks_nothing_and_speaks_of_no_key() {
        let rig = rig("off-again", false, false, json!([]));
        let output = play(&rig, Command::Off, false).unwrap();
        assert_eq!(output.result, json!({ "state": "off", "keyRemoved": false }));
        assert_eq!(output.text, "The service is already off.");
    }

    #[test]
    fn restart_asks_before_it_interrupts_transfers_and_force_skips_the_question() {
        let moving = json!({ "op": "transfers:list", "answer": [{ "spaceId": "s1", "downloads": [], "serving": [{ "path": "a.mov" }], "mirrors": [] }] });
        let asked = rig("restart-ask", true, true, json!([moving]));
        let failure = play(&asked, Command::Restart { force: false }, false).unwrap_err();
        assert_eq!(failure.exit_code(), 2);
        assert!(failure.message().contains("--force"));
        assert!(at(&asked, "launchctl bootout", "systemctl --user stop").is_none(), "nothing was stopped");

        let forced = rig("restart-force", true, true, json!([moving, { "op": "shutdown", "answer": {} }]));
        play(&forced, Command::Restart { force: true }, false).unwrap();
        let stop = at(&forced, "launchctl bootout", "systemctl --user stop").expect("the stop");
        let start = at(&forced, "launchctl bootstrap", "systemctl --user start").expect("the start");
        assert!(stop < start);
        assert_eq!(unsent(&forced), 0);
    }

    #[test]
    fn restart_leaves_a_back_end_the_app_runs_alone() {
        let rig = rig("restart-app", true, false, json!([]));
        let failure = play(&rig, Command::Restart { force: true }, false).unwrap_err();
        assert!(failure.message().contains("The app runs"));
        assert!(at(&rig, "launchctl bootstrap", "systemctl --user start").is_none());
    }

    // REGRESSION (FIX-CLI-RESTORE-STAGED: a restore over an unused identity was said to be done)
    #[test]
    fn a_restore_that_waits_for_a_restart_makes_it_when_asked_or_says_it_is_still_owed() {
        let restore = || {
            json!([
                { "op": "backup:inspect", "answer": { "otherComputerAt": null, "snapshots": [{ "name": "one", "createdAt": "2026-12-17T00:00:00Z", "suspect": null }] } },
                { "op": "backup:restore", "answer": { "ok": true, "settings": null } },
            ])
        };
        let play_restore = |rig: &Rig| {
            rig.script.borrow_mut().stdin.push_back("a passphrase".into());
            let mut ctx = ctx_with(rig.script.clone(), open_identity(), false, false, rig.dir.clone());
            let command = backup::Command::Restore { folder: "/mnt/backup".into(), snapshot: None, passphrase_stdin: true, old_computer_gone: true, restart: true, force: false };
            backup::run(&mut ctx, command)
        };
        let mut exchange = restore();
        exchange.as_array_mut().unwrap().extend([json!({ "op": "transfers:list", "answer": [] }), json!({ "op": "shutdown", "answer": {} })]);
        let service = rig("restore-restart", true, true, exchange);
        let output = play_restore(&service).unwrap();
        assert!(!output.restart_required);
        assert_eq!(output.result["restored"], true);
        assert!(at(&service, "launchctl bootstrap", "systemctl --user start").is_some(), "the restart was made");

        let app = rig("restore-app", true, false, restore());
        let failure = play_restore(&app).unwrap_err();
        assert!(failure.message().contains("ready"), "the staged restore is not lost sight of: {}", failure.message());
        assert!(failure.message().contains("The app runs"));
    }
}
