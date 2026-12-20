use super::{absolute, list, service, text};
use crate::ctx::Ctx;
use crate::failure::Failure;
use crate::ops;
use crate::output::{lines, Output};
use serde_json::{json, Value};

#[derive(clap::Subcommand)]
pub enum Command {
    /// The settings Mirall's back end keeps
    Show,
    /// Where downloads land
    DownloadFolder {
        folder: Option<String>,
        /// Go back to the system's Downloads folder
        #[arg(long, conflicts_with = "folder")]
        default: bool,
    },
    /// Limit transfer speed, in KB per second; 0 lifts a limit
    Bandwidth {
        #[arg(long, value_name = "KBPS")]
        download: Option<u64>,
        #[arg(long, value_name = "KBPS")]
        upload: Option<u64>,
    },
    /// The relay connections may go through
    #[command(subcommand)]
    Relay(RelayCommand),
}

#[derive(clap::Subcommand)]
pub enum RelayCommand {
    /// Use a relay: an open relay's key as an argument, or a private invite when asked for it
    #[command(long_about = "Use a relay. An open relay's key may be given as an argument. A private relay's invite holds a secret, so it is asked for without echo, or read from standard input with --ticket-stdin; it is never an argument.")]
    Set {
        /// An open relay's key
        key: Option<String>,
        /// Read the key or invite from standard input
        #[arg(long, conflicts_with = "key")]
        ticket_stdin: bool,
        /// The name to show for the relay
        #[arg(long, default_value = "Relay")]
        label: String,
        #[arg(long, value_parser = ["auto", "always"])]
        mode: Option<String>,
        /// Restart the back end when the change needs it
        #[arg(long)]
        restart: bool,
        /// With --restart, do not ask while transfers are moving
        #[arg(long, requires = "restart")]
        force: bool,
    },
    /// Stop using the relay and forget it
    Remove {
        #[arg(long)]
        restart: bool,
        #[arg(long, requires = "restart")]
        force: bool,
    },
    /// When the relay is used: never, when a direct connection fails, or always
    Mode {
        #[arg(value_parser = ["off", "auto", "always"])]
        mode: String,
    },
}

fn relay_of(network: &Value) -> Value {
    let relay = &network["relay"];
    json!({
        "mode": network["relayMode"],
        "key": relay["publicKey"],
        "kind": relay["kind"],
        "label": relay["label"],
        "lastTest": relay["lastTest"],
    })
}

fn relay_text(relay: &Value) -> String {
    match relay["key"].as_str() {
        None => "none".to_string(),
        Some(key) => format!("{} ({}, {}), mode {}", text(&relay["label"]), text(&relay["kind"]), key, text(&relay["mode"])),
    }
}

fn limit_text(value: &Value) -> String {
    match value.as_u64() {
        Some(0) | None => "unlimited".to_string(),
        Some(kbps) => format!("{kbps} KB/s"),
    }
}

fn shown(settings: &Value) -> Value {
    json!({
        "downloadFolder": settings["downloads"]["folder"],
        "downloadFolderIsDefault": settings["downloads"]["isDefault"],
        "bandwidth": { "downloadKBps": settings["network"]["downloadKBps"], "uploadKBps": settings["network"]["uploadKBps"] },
        "relay": relay_of(&settings["network"]),
    })
}

fn shown_text(result: &Value) -> String {
    lines(&[
        ("Download folder", text(&result["downloadFolder"])),
        ("Download limit", limit_text(&result["bandwidth"]["downloadKBps"])),
        ("Upload limit", limit_text(&result["bandwidth"]["uploadKBps"])),
        ("Relay", relay_text(&result["relay"])),
    ])
}

fn applied(ctx: &mut Ctx, answer: &Value, said: String, restart: bool, force: bool) -> Result<Output, Failure> {
    let needs_restart = answer["identityChanged"] == true;
    let mut output = Output::new(json!({ "relay": relay_of(&answer["network"]), "reconnected": answer["reconnected"] == true }), said);
    if needs_restart && restart {
        service::restart(ctx, force)?;
    } else {
        output.restart_required = needs_restart;
    }
    Ok(output)
}

pub fn run(ctx: &mut Ctx, command: Command) -> Result<Output, Failure> {
    match command {
        Command::Show => {
            let settings = ctx.call(&ops::SETTINGS_GET, json!({}))?;
            let roots = ctx.call(&ops::DOWNLOADS_ROOTS_STATUS, json!({}))?;
            let owed = ctx.call(&ops::NETWORK_RELAY_RESTART_GET, json!({}))?;
            let mut result = shown(&settings);
            result["unavailableFolders"] = roots["unavailable"].clone();
            result["relay"]["restartOwed"] = json!(owed["owed"] == true);
            let mut said = shown_text(&result);
            for folder in list(&roots["unavailable"]) {
                said.push_str(&format!("\nNot available right now: {}", text(folder)));
            }
            if owed["owed"] == true {
                said.push_str("\nThe relay change takes effect once the back end restarts: mirall service restart");
            }
            Ok(Output::new(result, said))
        }
        Command::DownloadFolder { folder, default } => {
            if folder.is_none() && !default {
                return Err(Failure::usage("Name a folder, or pass --default."));
            }
            let folder = folder.as_deref().map(absolute).transpose()?;
            let settings = ctx.call(&ops::SETTINGS_SET_DOWNLOAD_FOLDER, json!({ "folder": folder }))?;
            let result = shown(&settings);
            let said = format!("Downloads land in {}.", text(&result["downloadFolder"]));
            Ok(Output::new(result, said))
        }
        Command::Bandwidth { download, upload } => {
            if download.is_none() && upload.is_none() {
                return Err(Failure::usage("Give --download, --upload, or both."));
            }
            let settings = ctx.call(&ops::SETTINGS_SET_BANDWIDTH, json!({ "downloadKBps": download, "uploadKBps": upload }))?;
            let result = shown(&settings);
            let said = format!("Download {}, upload {}.", limit_text(&result["bandwidth"]["downloadKBps"]), limit_text(&result["bandwidth"]["uploadKBps"]));
            Ok(Output::new(result, said))
        }
        Command::Relay(RelayCommand::Set { key, ticket_stdin, label, mode, restart, force }) => {
            let input = match key {
                Some(key) => {
                    let checked = ctx.call(&ops::NETWORK_CHECK_RELAY_TICKET, json!({ "input": key }))?;
                    if checked["kind"] == "private" {
                        return Err(Failure::usage("A private relay's invite holds a secret and is never an argument. Run this without it to be asked, or pass --ticket-stdin."));
                    }
                    key
                }
                None => ctx.secret("Relay key or invite", ticket_stdin, "--ticket-stdin")?,
            };
            let answer = ctx.call(&ops::NETWORK_SET_RELAY_TICKET, json!({ "input": input.trim(), "label": label, "mode": mode.unwrap_or_else(|| "auto".to_string()) }))?;
            if answer["ok"] != true {
                return Err(Failure::failed(match answer["code"].as_str() {
                    Some("incomplete-invite") => "That invite is incomplete. Copy the whole of it.",
                    Some("unsupported-version") => "That invite was made for a newer version of Mirall.",
                    Some("checksum-failed") => "That invite is damaged. Copy it again.",
                    _ => "That is not a relay key or a relay invite.",
                }));
            }
            let said = format!("Using the relay {}.", relay_text(&relay_of(&answer["network"])));
            applied(ctx, &answer, said, restart, force)
        }
        Command::Relay(RelayCommand::Remove { restart, force }) => {
            let answer = ctx.call(&ops::NETWORK_SET_RELAY_TICKET, json!({}))?;
            applied(ctx, &answer, "The relay is removed.".to_string(), restart, force)
        }
        Command::Relay(RelayCommand::Mode { mode }) => {
            let answer = ctx.call(&ops::NETWORK_SET_RELAY, json!({ "mode": mode }))?;
            let said = format!("Relay mode is {mode}.");
            applied(ctx, &answer, said, false, false)
        }
    }
}
