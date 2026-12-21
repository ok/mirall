// What every command is handed: the back end, reached on first use, and the terminal.
use crate::failure::Failure;
use crate::ops::Op;
use crate::service::Runner;
use crate::session::{wait_through, Backend, Connector, Greeting};
use serde_json::Value;
use std::io::{self, BufRead, IsTerminal, Write};
use std::path::PathBuf;
use std::time::Duration;

pub trait Terminal {
    fn interactive(&self) -> bool;
    fn confirm(&mut self, question: &str) -> bool;
    fn secret(&mut self, prompt: &str) -> io::Result<String>;
    fn stdin_line(&mut self) -> io::Result<String>;
    fn note(&mut self, text: &str);
    fn working(&mut self, text: &str);
    fn print(&mut self, text: &str);
}

pub struct RealTerminal;

impl Terminal for RealTerminal {
    fn interactive(&self) -> bool {
        io::stdin().is_terminal()
    }

    fn confirm(&mut self, question: &str) -> bool {
        eprint!("{question} [y/N] ");
        let _ = io::stderr().flush();
        self.stdin_line().is_ok_and(|answer| matches!(answer.trim().to_lowercase().as_str(), "y" | "yes"))
    }

    fn secret(&mut self, prompt: &str) -> io::Result<String> {
        rpassword::prompt_password(format!("{prompt}: "))
    }

    fn stdin_line(&mut self) -> io::Result<String> {
        let mut line = String::new();
        io::stdin().lock().read_line(&mut line)?;
        Ok(line.trim_end_matches(['\r', '\n']).to_string())
    }

    fn note(&mut self, text: &str) {
        eprintln!("{text}");
    }

    // Said to a person watching a long run; a script reading the output gets none of it.
    fn working(&mut self, text: &str) {
        if io::stderr().is_terminal() && io::stdout().is_terminal() {
            eprintln!("{text}");
        }
    }

    fn print(&mut self, text: &str) {
        println!("{text}");
    }
}

pub struct Ctx {
    pub json: bool,
    pub data_dir: PathBuf,
    pub wait: Option<Duration>,
    pub term: Box<dyn Terminal>,
    pub runner: Box<dyn Runner>,
    pub connector: Box<dyn Connector>,
    pub backend: Option<Box<dyn Backend>>,
    pub actor: Option<String>,
}

impl Ctx {
    fn link(&mut self, locked_too: bool) -> Result<&mut Box<dyn Backend>, Failure> {
        if self.backend.is_none() {
            let connector = &mut self.connector;
            let actor = &mut self.actor;
            let backend = wait_through(self.wait, || {
                let backend = connector.connect()?;
                *actor = Some(backend.greeting().actor.clone());
                if !locked_too && backend.greeting().locked() {
                    return Err(Failure::Locked { code: backend.greeting().identity["code"].as_str().map(str::to_string) });
                }
                Ok(backend)
            })?;
            self.backend = Some(backend);
        }
        let backend = self.backend.as_mut().expect("a back end was just connected");
        if !locked_too && backend.greeting().locked() {
            return Err(Failure::Locked { code: backend.greeting().identity["code"].as_str().map(str::to_string) });
        }
        Ok(backend)
    }

    pub fn call(&mut self, op: &'static Op, args: Value) -> Result<Value, Failure> {
        self.link(false)?.call(op, args)
    }

    // For the requests a locked back end still serves.
    pub fn call_locked_too(&mut self, op: &'static Op, args: Value) -> Result<Value, Failure> {
        self.link(true)?.call(op, args)
    }

    pub fn greeting(&mut self) -> Result<Greeting, Failure> {
        Ok(self.link(true)?.greeting().clone())
    }

    pub fn open_greeting(&mut self) -> Result<Greeting, Failure> {
        Ok(self.link(false)?.greeting().clone())
    }

    pub fn next_event(&mut self, wait: Duration) -> Result<Option<Value>, Failure> {
        self.link(true)?.next_event(wait)
    }

    pub fn disconnect(&mut self) {
        self.backend = None;
    }

    // A quiet connection is closed by the back end, so none is held open behind a prompt.
    pub fn confirm(&mut self, question: &str, given: bool, flag: &str) -> Result<(), Failure> {
        if given {
            return Ok(());
        }
        if !self.term.interactive() {
            return Err(Failure::usage(format!("{question} Run this in a terminal to confirm, or pass {flag}.")));
        }
        self.disconnect();
        if self.term.confirm(question) { Ok(()) } else { Err(Failure::failed("Cancelled.")) }
    }

    pub fn secret(&mut self, what: &str, from_stdin: bool, flag: &str) -> Result<String, Failure> {
        let read = if from_stdin {
            self.term.stdin_line()
        } else if self.term.interactive() {
            self.disconnect();
            self.term.secret(what)
        } else {
            return Err(Failure::usage(format!("This needs the {}. Run it in a terminal to be asked, or pass {flag} and send it on standard input.", what.to_lowercase())));
        };
        match read {
            Ok(secret) if !secret.is_empty() => Ok(secret),
            Ok(_) => Err(Failure::usage(format!("The {} was empty.", what.to_lowercase()))),
            Err(err) => Err(Failure::failed(format!("Could not read the {}: {err}", what.to_lowercase()))),
        }
    }

    pub fn new_secret(&mut self, what: &str, from_stdin: bool, flag: &str) -> Result<String, Failure> {
        let first = self.secret(what, from_stdin, flag)?;
        if from_stdin {
            return Ok(first);
        }
        match self.term.secret(&format!("{what} again")) {
            Ok(second) if second == first => Ok(first),
            Ok(_) => Err(Failure::failed("The two entries differ.")),
            Err(err) => Err(Failure::failed(format!("Could not read the {}: {err}", what.to_lowercase()))),
        }
    }
}
