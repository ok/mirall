// Doubles for the back end, the terminal and the service manager, and the recorded examples: one
// file per command in cli/examples, holding what the back end answered and what the command made of
// it. The `result` of a command is a promise to scripts, so its examples only ever gain fields.
use crate::ctx::{Ctx, Terminal};
use crate::failure::Failure;
use crate::ops::Op;
use crate::service::Runner;
use crate::session::{Backend, Connector, Greeting};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::io;
use std::path::PathBuf;
use std::rc::Rc;
use std::time::Duration;

#[derive(Default)]
pub struct Script {
    pub exchange: VecDeque<Value>,
    pub confirms: VecDeque<bool>,
    pub secrets: VecDeque<String>,
    pub stdin: VecDeque<String>,
    pub events: VecDeque<Value>,
    pub printed: Vec<String>,
    pub noted: Vec<String>,
    pub ran: Vec<String>,
    pub tools: Vec<(String, Option<String>)>,
    pub connects: usize,
    // How many connects find nobody there before the back end answers.
    pub absent: usize,
}

pub type Shared = Rc<RefCell<Script>>;

struct Scripted {
    script: Shared,
    greeting: Greeting,
}

fn without_nulls(args: &Value) -> Value {
    Value::Object(args.as_object().map(|map| map.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.clone(), v.clone())).collect()).unwrap_or_default())
}

impl Backend for Scripted {
    fn greeting(&self) -> &Greeting {
        &self.greeting
    }

    fn call(&mut self, op: &'static Op, args: Value) -> Result<Value, Failure> {
        crate::conn::request_frame("1", op, &args).unwrap_or_else(|problem| panic!("{problem}"));
        let step = self.script.borrow_mut().exchange.pop_front().unwrap_or_else(|| panic!("{} was sent, and the example expects no further request", op.name));
        assert_eq!(step["op"], op.name, "the example expects another request here");
        if !step["args"].is_null() {
            assert_eq!(without_nulls(&args), step["args"], "arguments of {}", op.name);
        }
        match step["error"].as_str() {
            Some(code) => Err(Failure::Backend { code: code.to_string(), message: step["message"].as_str().unwrap_or_default().to_string() }),
            None => Ok(step["answer"].clone()),
        }
    }

    fn next_event(&mut self, _wait: Duration) -> Result<Option<Value>, Failure> {
        match self.script.borrow_mut().events.pop_front() {
            Some(event) => Ok(Some(event)),
            None => Err(Failure::failed("the example's events ran out")),
        }
    }
}

struct ScriptedConnector {
    script: Shared,
    greeting: Greeting,
}

impl Connector for ScriptedConnector {
    fn connect(&mut self) -> Result<Box<dyn Backend>, Failure> {
        self.script.borrow_mut().connects += 1;
        if self.script.borrow().absent > 0 {
            self.script.borrow_mut().absent -= 1;
            return Err(Failure::NotRunning { tried: "the back end".into(), hint: String::new() });
        }
        Ok(Box::new(Scripted { script: self.script.clone(), greeting: self.greeting.clone() }))
    }
}

struct ScriptedTerminal {
    script: Shared,
    interactive: bool,
}

impl Terminal for ScriptedTerminal {
    fn interactive(&self) -> bool {
        self.interactive
    }

    fn confirm(&mut self, _question: &str) -> bool {
        self.script.borrow_mut().confirms.pop_front().expect("the example answers every question")
    }

    fn secret(&mut self, _prompt: &str) -> io::Result<String> {
        Ok(self.script.borrow_mut().secrets.pop_front().expect("the example holds every secret asked for"))
    }

    fn stdin_line(&mut self) -> io::Result<String> {
        Ok(self.script.borrow_mut().stdin.pop_front().expect("the example holds every line read"))
    }

    fn note(&mut self, text: &str) {
        self.script.borrow_mut().noted.push(text.to_string());
    }

    fn working(&mut self, _text: &str) {}

    fn print(&mut self, text: &str) {
        self.script.borrow_mut().printed.push(text.to_string());
    }
}

struct ScriptedRunner {
    script: Shared,
}

impl Runner for ScriptedRunner {
    // A tool the script does not name succeeds and prints nothing.
    fn run(&mut self, program: &str, args: &[&str]) -> Option<String> {
        let tool = program.rsplit(['/', '\\']).next().unwrap_or(program);
        let line = format!("{tool} {}", args.join(" "));
        let mut script = self.script.borrow_mut();
        script.ran.push(line.clone());
        let scripted = script.tools.iter().position(|(start, _)| line.starts_with(start.as_str()));
        match scripted {
            Some(at) => script.tools[at].1.clone(),
            None => Some(String::new()),
        }
    }

    fn pause(&mut self, _time: Duration) {}
}

pub fn greeting(identity: Value) -> Greeting {
    Greeting { actor: String::new(), app_version: env!("MIRALL_VERSION").into(), channel: "production".into(), socket: "/data/run/daemon.sock".into(), identity }
}

pub fn open_identity() -> Value {
    json!({ "locked": false, "code": null, "restore": null, "twin": null })
}

pub fn ctx_with(script: Shared, identity: Value, interactive: bool, json: bool, data_dir: PathBuf) -> Ctx {
    Ctx {
        json,
        data_dir,
        wait: None,
        term: Box::new(ScriptedTerminal { script: script.clone(), interactive }),
        runner: Box::new(ScriptedRunner { script: script.clone() }),
        connector: Box::new(ScriptedConnector { script, greeting: greeting(identity) }),
        backend: None,
        actor: None,
    }
}

pub fn strings(value: &Value) -> VecDeque<String> {
    value.as_array().map(|list| list.iter().map(|v| v.as_str().unwrap_or_default().to_string()).collect()).unwrap_or_default()
}

#[cfg(unix)]
mod examples {
    use super::*;
    use crate::commands;
    use crate::Cli;
    use clap::{CommandFactory, Parser};
    use std::fs;
    use std::path::Path;

    fn load() -> Vec<(String, Value)> {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("examples");
        let mut out: Vec<(String, Value)> = fs::read_dir(dir)
            .expect("cli/examples")
            .map(|entry| entry.expect("an entry").path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
            .map(|path| {
                let name = path.file_name().unwrap().to_string_lossy().into_owned();
                let example = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap_or_else(|err| panic!("{name}: {err}"));
                (name, example)
            })
            .collect();
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    // With MIRALL_RECORD_EXAMPLES set, an example that names no outcome yet gains the one its
    // command produces. An example that names one is never rewritten.
    fn record(name: &str, example: &Value, output: &crate::output::Output) {
        let mut filled = example.clone();
        filled["result"] = output.result.clone();
        filled["text"] = json!(output.text);
        if output.restart_required {
            filled["restartRequired"] = json!(true);
        }
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("examples").join(name);
        fs::write(path, serde_json::to_string_pretty(&filled).expect("an example") + "\n").expect("the example's file");
    }

    fn play(name: &str, example: &Value) {
        let script: Shared = Rc::new(RefCell::new(Script {
            exchange: example["exchange"].as_array().cloned().unwrap_or_default().into(),
            confirms: example["confirm"].as_array().map(|list| list.iter().map(|v| v == true).collect()).unwrap_or_default(),
            secrets: strings(&example["secrets"]),
            stdin: strings(&example["stdin"]),
            ..Script::default()
        }));
        let mut args = vec!["mirall".to_string()];
        args.extend(strings(&example["args"]));
        let cli = Cli::try_parse_from(&args).unwrap_or_else(|err| panic!("{name}: {err}"));
        let identity = if example["identity"].is_null() { open_identity() } else { example["identity"].clone() };
        let data_dir = PathBuf::from("/nonexistent/mirall");
        let mut ctx = ctx_with(script.clone(), identity, example["interactive"] == true, cli.global.json, data_dir);
        let outcome = commands::run(&mut ctx, cli.command, None);
        let left = script.borrow().exchange.len();
        assert_eq!(left, 0, "{name}: {left} recorded requests were never sent");
        let unnamed = example["error"].is_null() && example["text"].is_null();
        match (&outcome, example["error"].is_object()) {
            (Ok(output), false) if unnamed && std::env::var_os("MIRALL_RECORD_EXAMPLES").is_some() => record(name, example, output),
            (Ok(output), false) => {
                assert_eq!(output.result, example["result"], "{name}: result");
                assert_eq!(output.text, example["text"].as_str().unwrap_or_default(), "{name}: text");
                assert_eq!(output.restart_required, example["restartRequired"] == true, "{name}: restart required");
            }
            (Err(failure), true) => {
                assert_eq!(failure.code(), example["error"]["code"], "{name}: {}", failure.message());
                assert_eq!(failure.exit_code(), example["error"]["exit"], "{name}: exit code");
            }
            (Ok(output), true) => panic!("{name}: expected {}, got {:?}", example["error"], output.result),
            (Err(failure), false) => panic!("{name}: {} ({})", failure.message(), failure.code()),
        }
        if example["noted"].is_array() {
            assert_eq!(json!(script.borrow().noted), example["noted"], "{name}: notes");
        }
    }

    #[test]
    fn every_recorded_example_plays_as_recorded() {
        for (name, example) in load() {
            play(&name, &example);
        }
    }

    fn leaves(command: &clap::Command, path: &mut Vec<String>, out: &mut Vec<Vec<String>>) {
        let subs: Vec<&clap::Command> = command.get_subcommands().filter(|sub| sub.get_name() != "help").collect();
        if subs.is_empty() {
            out.push(path.clone());
        }
        for sub in subs {
            path.push(sub.get_name().to_string());
            leaves(sub, path, out);
            path.pop();
        }
    }

    // `use` reads and writes this user's own choice, and `service` drives the system's service
    // manager: both are tested beside their code.
    const TESTED_ELSEWHERE: &[&str] = &["use", "service"];

    #[test]
    fn every_command_has_a_recorded_example() {
        let mut all = Vec::new();
        leaves(&Cli::command(), &mut Vec::new(), &mut all);
        let examples: Vec<VecDeque<String>> = load().iter().map(|(_, example)| strings(&example["args"])).collect();
        let missing: Vec<String> = all
            .iter()
            .filter(|path| !TESTED_ELSEWHERE.contains(&path[0].as_str()))
            .filter(|path| !examples.iter().any(|args| path.iter().all(|word| args.contains(word))))
            .map(|path| path.join(" "))
            .collect();
        assert!(missing.is_empty(), "no example for: {missing:?}");
    }
}

mod coverage {
    use crate::ops;
    use std::fs;
    use std::path::Path;

    // Requests no command uses, each with the reason it stays with the app.
    const APP_INTERNAL: &[(&str, &str)] = &[
        ("audit:cancel-check", "stops a file check the same connection started; a command stops its own by ending"),
        ("backup:prompt", "records that the app showed its backup prompt"),
        ("downloads:roots-status", "marks the app's remembered download folders that are out of reach, for its folder menu"),
        ("event:foreign-folder-fs-event", "the app's file watcher reports to the back end"),
        ("event:loose-file-fs-event", "the app's file watcher reports to the back end"),
        ("event:owned-folder-fs-event", "the app's file watcher reports to the back end"),
        ("events:resume", "replays missed events to a window that stays open"),
        ("feedback:send", "the app's feedback form"),
        ("files:download", "one file of a batch; files:download-many carries any number"),
        ("files:reveal", "opens the system's file manager"),
        ("folders:reveal-roots", "opens the system's file manager"),
        ("foreign-folder:cancel-preview", "stops a preview the same connection runs; a command stops its own by ending"),
        ("foreign-folder:list-all", "mounts:list-all holds the same rows"),
        ("identity:set-aside", "recovery is led by the app's own screens"),
        ("identity:unlock", "the key reaches the back end from the app only"),
        ("identity:unlock-from-backup", "recovery is led by the app's own screens"),
        ("network:online-hint", "passes on what the app's window knows of the connection"),
        ("owned-folder:cancel-preview", "stops a preview the same connection runs; a command stops its own by ending"),
        ("owned-folder:list-all", "mounts:list-all holds the same rows"),
        ("serving:detail-subscribe", "a live feed for an open panel"),
        ("serving:detail-unsubscribe", "a live feed for an open panel"),
        ("serving:summary-list", "transfers:list holds the same rows"),
        ("setVerbose", "lasts as long as its connection, and a command's ends with it"),
        ("share:changes", "feeds an open listing with what changed"),
        ("share:create", "share:create-and-mount shares a folder in one step"),
        ("share:delete", "owned-folder:delete stops sharing and forgets the folder's place together"),
        ("share:list-under-way", "the progress rows of an open listing"),
        ("share:read-file", "one file of a batch; share:read-files carries any number"),
        ("share:reveal-file", "opens the system's file manager"),
        ("share:reveal-folder", "opens the system's file manager"),
        ("share:selection-summary", "counts what is ticked in an open listing"),
        ("tips:answer", "the app's own hints"),
        ("tips:due", "the app's own hints"),
        ("tips:noted", "the app's own hints"),
        ("tips:palette-opened", "the app's own hints"),
        ("tips:space-opened", "the app's own hints"),
    ];

    fn sources(dir: &Path, out: &mut String) {
        for entry in fs::read_dir(dir).expect("the crate's sources") {
            let path = entry.expect("an entry").path();
            if path.is_dir() {
                sources(&path, out);
            } else if path.extension().is_some_and(|ext| ext == "rs") && path.file_name().is_some_and(|name| name != "testing.rs") {
                out.push_str(&fs::read_to_string(&path).expect("a source file"));
            }
        }
    }

    fn named(source: &str, constant: &str) -> bool {
        let needle = format!("ops::{constant}");
        source.match_indices(&needle).any(|(at, _)| !source[at + needle.len()..].starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
    }

    #[test]
    fn every_request_is_used_by_a_command_or_listed_as_the_apps_own() {
        let mut source = String::new();
        sources(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut source);
        let mut unaccounted = Vec::new();
        let mut twice = Vec::new();
        for (constant, op) in ops::ALL {
            let used = named(&source, constant);
            let listed = APP_INTERNAL.iter().any(|(name, _)| *name == op.name);
            if !used && !listed {
                unaccounted.push(op.name);
            }
            if used && listed {
                twice.push(op.name);
            }
        }
        assert!(unaccounted.is_empty(), "neither used by a command nor listed as the app's own: {unaccounted:?}");
        assert!(twice.is_empty(), "used by a command and still listed as the app's own: {twice:?}");
        let gone: Vec<&str> = APP_INTERNAL.iter().map(|(name, _)| *name).filter(|name| !ops::ALL.iter().any(|(_, op)| op.name == *name)).collect();
        assert!(gone.is_empty(), "listed as the app's own, and no longer a request: {gone:?}");
        assert!(APP_INTERNAL.iter().all(|(_, reason)| !reason.is_empty()));
    }
}
