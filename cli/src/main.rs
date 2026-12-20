mod commands;
mod conn;
mod ctx;
mod discover;
mod error_text;
mod failure;
mod ops;
mod output;
mod service;
mod session;
mod target;
#[cfg(test)]
mod testing;
mod transport;

use clap::{Args, Parser};
use ctx::{Ctx, RealTerminal};
use failure::Failure;
use output::Output;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;

#[derive(Parser)]
#[command(
    name = "mirall",
    version = session::VERSION,
    about = "Mirall command line client",
    long_about = "Mirall from the command line. Talks to Mirall running on this computer, whether the app or its login service runs it, and starts nothing on its own.",
    after_help = "Exit codes: 0 done, 1 failed, 2 wrong usage, 3 Mirall is not running, 4 not answering, 5 another version, 6 locked, 7 connection refused.",
    subcommand_required = true,
    arg_required_else_help = true
)]
pub struct Cli {
    #[command(flatten)]
    pub global: Global,
    #[command(subcommand)]
    pub command: commands::Command,
}

#[derive(Args, Default)]
pub struct Global {
    /// Print one JSON object instead of text
    #[arg(long, global = true)]
    pub json: bool,
    /// The Mirall to talk to: "local" or this computer's name
    #[arg(long, global = true, value_name = "NAME")]
    pub on: Option<String>,
    /// Talk to the Mirall of another data folder (development and tests)
    #[arg(long, global = true, value_name = "FOLDER")]
    pub storage: Option<PathBuf>,
    /// Wait for Mirall to be running, answering and unlocked (60 seconds unless given)
    #[arg(long, global = true, value_name = "SECONDS", num_args = 0..=1, require_equals = true, default_missing_value = "60")]
    pub wait: Option<u64>,
}

pub fn envelope(actor: Option<&str>, outcome: &Result<Output, Failure>) -> Value {
    let mut out = serde_json::Map::new();
    if let Some(actor) = actor {
        out.insert("actor".into(), json!(actor));
    }
    match outcome {
        Ok(output) => {
            out.insert("result".into(), output.result.clone());
            if output.restart_required {
                out.insert("restartRequired".into(), json!(true));
            }
        }
        Err(failure) => {
            out.insert("error".into(), json!({ "code": failure.code(), "message": failure.message() }));
        }
    }
    Value::Object(out)
}

pub const RESTART_NOTE: &str = "This takes effect once Mirall's back end restarts: mirall service restart";

fn finish(ctx: &mut Ctx, outcome: Result<Output, Failure>) -> i32 {
    let code = outcome.as_ref().err().map_or(0, Failure::exit_code);
    if ctx.json {
        let silent = outcome.as_ref().is_ok_and(|output| output.result.is_null() && output.text.is_empty());
        if !silent {
            ctx.term.print(&envelope(ctx.actor.as_deref(), &outcome).to_string());
        }
    }
    match outcome {
        Ok(output) => {
            if !ctx.json && !output.text.is_empty() {
                ctx.term.print(&output.text);
            }
            if output.restart_required {
                ctx.term.note(RESTART_NOTE);
            }
        }
        Err(failure) => ctx.term.note(&format!("mirall: {}", failure.message())),
    }
    code
}

fn main() {
    let cli = Cli::parse();
    let data_dir = target::data_dir(cli.global.storage.clone());
    let wait = cli.global.wait.map(Duration::from_secs);
    let mut ctx = Ctx {
        json: cli.global.json,
        data_dir: data_dir.clone(),
        wait,
        term: Box::new(RealTerminal),
        runner: Box::new(service::SystemRunner),
        connector: Box::new(session::LiveConnector::new(data_dir)),
        backend: None,
        actor: None,
    };
    let outcome = commands::run(&mut ctx, cli.command, cli.global.on.as_deref());
    ctx.disconnect();
    let code = finish(&mut ctx, outcome);
    std::process::exit(code);
}
