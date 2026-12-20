use super::{list, service, text};
use crate::ctx::Ctx;
use crate::failure::Failure;
use crate::ops;
use crate::output::{bytes, lines, when, Output};
use serde_json::{json, Value};

#[derive(clap::Subcommand)]
pub enum Command {
    /// Whether the back end answers
    Ping,
    /// How this computer is connected
    Network,
    /// Check the connections now: are they alive, and can others reach this computer
    Check {
        /// Check reachability even when it was checked a moment ago
        #[arg(long)]
        force: bool,
    },
    /// Drop every connection and connect again
    Reconnect,
    /// Whether the relay in the settings can be reached
    RelayTest,
    /// What Mirall's data takes on disk
    Storage {
        /// Measure the history first, which can take a while
        #[arg(long)]
        measure: bool,
    },
    /// Free the disk space old history takes
    FreeUp {
        /// Do not ask to confirm
        #[arg(long)]
        yes: bool,
        /// Restart the back end when freeing needs it
        #[arg(long)]
        restart: bool,
        /// With --restart, do not ask while transfers are moving
        #[arg(long, requires = "restart")]
        force: bool,
    },
    /// The newest lines of the back end's own log
    Logs {
        #[arg(long, default_value_t = 200)]
        lines: u64,
        /// Keep paths, keys and addresses as they are
        #[arg(long)]
        unredacted: bool,
    },
    /// The support bundle, as JSON
    Bundle {
        /// Keep paths, keys and addresses as they are
        #[arg(long)]
        unredacted: bool,
        /// Write the bundle to this file instead of printing it
        #[arg(long, value_name = "FILE")]
        output: Option<String>,
    },
}

fn storage_output(info: &Value) -> Output {
    let n = |field: &str| info[field].as_u64().unwrap_or(0);
    let spaces: Vec<Value> = list(&info["spaces"]).iter().map(|s| json!({ "id": s["spaceId"], "name": s["name"], "bytes": s["ownCatalogBytes"].as_u64().unwrap_or(0) + s["memberCatalogBytes"].as_u64().unwrap_or(0) })).collect();
    let result = json!({
        "path": info["storagePath"],
        "totalBytes": n("totalDiskUsage"),
        "historyBytes": n("historyBytes"),
        "activityLogBytes": n("activityLogBytes"),
        "reclaimableBytes": n("reclaimableBytes"),
        "historyMeasuredAt": info["historyMeasuredAt"],
        "spaces": spaces,
    });
    let said = lines(&[
        ("Data", text(&info["storagePath"])),
        ("Size", bytes(n("totalDiskUsage"))),
        ("History", bytes(n("historyBytes"))),
        ("Activity log", bytes(n("activityLogBytes"))),
        ("Can be freed", bytes(n("reclaimableBytes"))),
    ]);
    Output::new(result, said)
}

pub fn run(ctx: &mut Ctx, command: Command) -> Result<Output, Failure> {
    match command {
        Command::Ping => {
            ctx.call(&ops::PING, json!({}))?;
            Ok(Output::new(json!({ "answered": true }), "Mirall answers."))
        }
        Command::Network => {
            let status = ctx.call(&ops::NETWORK_STATUS_GET, json!({}))?;
            let result = json!({
                "state": status["state"],
                "peers": status["peerCount"],
                "announced": status["announced"],
                "reachability": status["canary"]["state"],
                "cause": status["canary"]["reason"],
                "firewalled": status["nat"]["firewalled"],
            });
            let said = lines(&[
                ("State", text(&status["state"])),
                ("Peers", status["peerCount"].as_u64().unwrap_or(0).to_string()),
                ("Reachability", status["canary"]["state"].as_str().unwrap_or("unknown").to_string()),
            ]);
            Ok(Output::new(result, said))
        }
        Command::Check { force } => {
            let liveness = ctx.call(&ops::NETWORK_CHECK_LIVENESS, json!({}))?;
            let canary = ctx.call(&ops::NETWORK_PROBE_CANARY, json!({ "force": force }))?;
            let dead = liveness["failures"].as_u64().unwrap_or(0);
            let result = json!({ "deadConnections": dead, "reachability": canary["state"], "checkedAt": canary["at"] });
            Ok(Output::new(result, format!("{dead} connections did not answer. Reachability: {}.", text(&canary["state"]))))
        }
        Command::Reconnect => {
            let answer = ctx.call(&ops::NETWORK_RECONNECT, json!({}))?;
            if answer["ok"] != true {
                return Err(Failure::failed("Mirall reconnected a moment ago. Try again shortly."));
            }
            let dropped = answer["control"].as_u64().unwrap_or(0) + answer["content"].as_u64().unwrap_or(0);
            Ok(Output::new(json!({ "reconnected": true, "dropped": dropped }), format!("Dropped {dropped} connections; Mirall is connecting again.")))
        }
        Command::RelayTest => {
            let settings = ctx.call(&ops::SETTINGS_GET, json!({}))?;
            let Some(key) = settings["network"]["relay"]["publicKey"].as_str() else {
                return Err(Failure::failed("No relay is set. Set one with: mirall settings relay set"));
            };
            let answer = ctx.call(&ops::NETWORK_TEST_RELAY, json!({ "publicKey": key }))?;
            let reachable = answer["ok"] == true;
            let said = if reachable { "The relay can be reached.".to_string() } else { format!("The relay cannot be reached: {}.", answer["reason"].as_str().unwrap_or("no answer")) };
            Ok(Output::new(json!({ "key": key, "reachable": reachable, "reason": answer["reason"] }), said))
        }
        Command::Storage { measure } => {
            if measure {
                ctx.term.working("Measuring the history. This can take a while.");
            }
            let info = if measure { ctx.call(&ops::STORAGE_MEASURE, json!({}))? } else { ctx.call(&ops::STORAGE_INFO, json!({}))? };
            Ok(storage_output(&info))
        }
        Command::FreeUp { yes, restart, force } => {
            ctx.confirm("Free the space old history takes? This cannot be undone.", yes, "--yes")?;
            let answer = ctx.call(&ops::STORAGE_FREE_UP, json!({}))?;
            let needs_restart = answer["restartRequired"] == true;
            let mut output = Output::new(json!({ "requested": answer["requested"] }), "Freeing space.");
            if needs_restart && restart {
                service::restart(ctx, force)?;
            } else {
                output.restart_required = needs_restart;
            }
            Ok(output)
        }
        Command::Logs { lines, unredacted } => {
            let answer = ctx.call_locked_too(&ops::DIAGNOSTICS_LOG_LINES, json!({ "limit": lines, "redact": !unredacted }))?;
            let rows: Vec<Value> = list(&answer["lines"]).iter().map(|line| json!({ "at": line["at"], "level": line["level"], "text": line["text"] })).collect();
            let said = rows.iter().map(|row| format!("{} {:<5} {}", when(row["at"].as_u64().unwrap_or(0)), text(&row["level"]), text(&row["text"]))).collect::<Vec<_>>().join("\n");
            Ok(Output::new(json!({ "redacted": !unredacted, "lines": rows }), said))
        }
        Command::Bundle { unredacted, output } => {
            let bundle = ctx.call(&ops::DIAGNOSTICS_EXPORT, json!({ "redact": !unredacted }))?;
            match output {
                Some(file) => {
                    let pretty = serde_json::to_string_pretty(&bundle).map_err(|err| Failure::failed(err.to_string()))?;
                    std::fs::write(&file, pretty).map_err(|err| Failure::failed(format!("Could not write {file}: {err}")))?;
                    Ok(Output::new(json!({ "file": file, "redacted": !unredacted }), format!("Wrote the support bundle to {file}.")))
                }
                None => {
                    let pretty = serde_json::to_string_pretty(&bundle).map_err(|err| Failure::failed(err.to_string()))?;
                    Ok(Output::new(json!({ "redacted": !unredacted, "bundle": bundle }), pretty))
                }
            }
        }
    }
}
