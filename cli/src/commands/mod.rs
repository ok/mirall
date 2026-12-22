// One module per group of commands. Each command names the requests it uses through `ops::`, which
// is what the coverage test reads.
pub mod activity;
pub mod backup;
pub mod diagnostics;
pub mod members;
pub mod organization;
pub mod profile;
pub mod service;
pub mod settings;
pub mod share;
pub mod transfers;
pub mod spaces;
pub mod status;
pub mod use_;

use crate::ctx::Ctx;
use crate::failure::Failure;
use crate::ops;
use crate::output::Output;
use crate::session::LOST;
use crate::target;
use clap::Subcommand;
use serde_json::{json, Value};
use std::path::{Component, PathBuf};
use std::time::{Duration, Instant};

#[derive(Subcommand)]
pub enum Command {
    /// What Mirall is doing on this computer
    Status(status::Args),
    /// Show or choose the Mirall that commands talk to
    Use(use_::Args),
    /// Spaces: list, create, join, leave, change
    #[command(subcommand)]
    Spaces(spaces::Command),
    /// The people in a space: invite, approve, remove, roles
    #[command(subcommand)]
    Members(members::Command),
    /// Shared folders and files: list, share, download, mirror
    #[command(subcommand)]
    Share(share::Command),
    /// Downloads, uploads and mirrors under way
    #[command(subcommand)]
    Transfers(transfers::Command),
    /// The settings Mirall's back end keeps: downloads, speed limits, relay
    #[command(subcommand)]
    Settings(settings::Command),
    /// The login service that runs Mirall without its window
    #[command(subcommand)]
    Service(service::Command),
    /// Network checks, storage, logs and the support bundle
    #[command(subcommand)]
    Diagnostics(diagnostics::Command),
    /// The backup of Mirall's own data, and restoring it
    #[command(subcommand)]
    Backup(backup::Command),
    /// The activity log
    #[command(subcommand)]
    Activity(activity::Command),
    /// Your name, and which computer writes as you
    #[command(subcommand)]
    Profile(profile::Command),
    /// An organization's configuration: show, accept, leave
    #[command(subcommand)]
    Organization(organization::Command),
}

pub fn run(ctx: &mut Ctx, command: Command, on: Option<&str>) -> Result<Output, Failure> {
    if let Command::Use(args) = command {
        return use_::run(args, on);
    }
    target::check(on)?;
    match command {
        Command::Status(args) => status::run(ctx, args),
        Command::Spaces(command) => spaces::run(ctx, command),
        Command::Members(command) => members::run(ctx, command),
        Command::Share(command) => share::run(ctx, command),
        Command::Transfers(command) => transfers::run(ctx, command),
        Command::Settings(command) => settings::run(ctx, command),
        Command::Service(command) => service::run(ctx, command),
        Command::Diagnostics(command) => diagnostics::run(ctx, command),
        Command::Backup(command) => backup::run(ctx, command),
        Command::Activity(command) => activity::run(ctx, command),
        Command::Profile(command) => profile::run(ctx, command),
        Command::Organization(command) => organization::run(ctx, command),
        Command::Use(_) => unreachable!("handled above"),
    }
}

const SETTLE: Duration = Duration::from_millis(300);
const RECONNECT_WITHIN: Duration = Duration::from_secs(60);

fn emit(ctx: &mut Ctx, output: &Output) {
    if ctx.json {
        let line = crate::envelope(ctx.actor.as_deref(), &Ok(Output::new(output.result.clone(), "")));
        ctx.term.print(&line.to_string());
    } else {
        ctx.term.print(&output.text);
    }
}

// Prints the snapshot, then again each time the back end reports a change that alters it. Ends only
// when the process is stopped, or when the back end stays away.
pub fn follow(ctx: &mut Ctx, snapshot: fn(&mut Ctx) -> Result<Output, Failure>) -> Result<Output, Failure> {
    let mut shown = snapshot(ctx)?;
    emit(ctx, &shown);
    let mut changed_at: Option<Instant> = None;
    loop {
        match ctx.next_event(SETTLE) {
            Ok(Some(_)) => changed_at = changed_at.or(Some(Instant::now())),
            Ok(None) => {}
            Err(Failure::Failed(message)) if message == LOST => {
                ctx.disconnect();
                let earlier = ctx.wait.replace(RECONNECT_WITHIN);
                let again = ctx.greeting();
                ctx.wait = earlier;
                again?;
                changed_at = Some(Instant::now() - SETTLE);
            }
            Err(other) => return Err(other),
        }
        if changed_at.is_some_and(|at| at.elapsed() >= SETTLE) {
            changed_at = None;
            let now = snapshot(ctx)?;
            if now.result != shown.result {
                emit(ctx, &now);
                shown = now;
            }
        }
    }
}

pub fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_string()
}

pub fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

// One of `candidates` by its id, or by a name that only one of them carries.
pub fn pick(kind: &str, wanted: &str, candidates: &[Value], id: &str, names: &[&str]) -> Result<Value, Failure> {
    if let Some(exact) = candidates.iter().find(|candidate| candidate[id] == wanted) {
        return Ok(exact.clone());
    }
    let lowered = wanted.to_lowercase();
    let named: Vec<&Value> = candidates.iter().filter(|candidate| names.iter().any(|name| candidate[*name].as_str().is_some_and(|text| text.to_lowercase() == lowered))).collect();
    match named.as_slice() {
        [one] => Ok((*one).clone()),
        [] => Err(Failure::failed(format!("There is no {kind} \"{wanted}\"."))),
        several => {
            let ids: Vec<String> = several.iter().map(|candidate| text(&candidate[id])).collect();
            Err(Failure::usage(format!("More than one {kind} is named \"{wanted}\". Name it by its id: {}", ids.join(", "))))
        }
    }
}

pub fn find_space(ctx: &mut Ctx, wanted: &str) -> Result<Value, Failure> {
    let spaces = ctx.call(&ops::SPACES_LIST, json!({}))?;
    pick("space", wanted, list(&spaces), "spaceId", &["name"])
}

pub fn find_share(ctx: &mut Ctx, space_id: &str, wanted: &str) -> Result<Value, Failure> {
    let shares = ctx.call(&ops::SHARE_LIST, json!({ "spaceId": space_id }))?;
    pick("shared folder", wanted, list(&shares), "id", &["displayName", "name"])
}

pub fn find_member(ctx: &mut Ctx, space_id: &str, wanted: &str) -> Result<Value, Failure> {
    let members = ctx.call(&ops::SPACE_MEMBERS, json!({ "spaceId": space_id }))?;
    pick("member", wanted, list(&members), "publicKey", &["displayName"])
}

// Without "." and "..": the back end keeps a path as it is sent, and its file watcher reports the
// plain one.
pub fn absolute(path: &str) -> Result<String, Failure> {
    let plain = |full: PathBuf| {
        full.components().fold(PathBuf::new(), |mut out, part| {
            if part == Component::ParentDir {
                out.pop();
            } else {
                out.push(part);
            }
            out
        })
    };
    std::path::absolute(path).map(|full| plain(full).display().to_string()).map_err(|err| Failure::usage(format!("\"{path}\" is not a path: {err}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    // REGRESSION (FIX-CLI-DOTDOT: a shared file kept the ".." it was named with, and its changes were missed)
    #[cfg(unix)]
    #[test]
    fn a_path_is_sent_without_dots() {
        let here = std::env::current_dir().unwrap();
        assert_eq!(absolute("../report.pdf").unwrap(), here.parent().unwrap().join("report.pdf").display().to_string());
        assert_eq!(absolute("/a/b/../../c/./d.txt").unwrap(), "/c/d.txt");
        assert_eq!(absolute("/../a").unwrap(), "/a", "nothing is above the root");
    }
}
