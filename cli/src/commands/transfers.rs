use super::{find_share, find_space, follow, list, text};
use crate::ctx::Ctx;
use crate::failure::Failure;
use crate::ops;
use crate::output::{bytes, table, Output};
use serde_json::{json, Value};

#[derive(clap::Subcommand)]
pub enum Command {
    /// What is being downloaded, sent and mirrored
    List {
        /// Stay connected and print the list again whenever it changes
        #[arg(long)]
        follow: bool,
    },
    /// Pause every download
    PauseAll,
    /// Go on with every paused download
    ResumeAll,
    /// Pause one download, by the id `transfers list` shows
    Pause { id: String },
    /// Cancel one download, by the id `transfers list` shows
    Cancel { id: String },
    /// Cancel every download of one shared folder
    CancelFolder { space: String, folder: String },
    /// Stop adding a single file that is still being read
    CancelAdding { space: String, name: String },
    /// Transfer speed over the last minutes, the last hour or today
    Rates {
        #[arg(long, default_value = "5m", value_parser = ["5m", "1h", "today"])]
        window: String,
    },
}

// `pendingBytes` is what has arrived. A failed download carries none, and counts as whole.
fn remaining(file: &Value) -> u64 {
    file["size"].as_u64().unwrap_or(0).saturating_sub(file["pendingBytes"].as_u64().unwrap_or(0))
}

fn snapshot(ctx: &mut Ctx) -> Result<Output, Failure> {
    let spaces = ctx.call(&ops::TRANSFERS_LIST, json!({}))?;
    let mut downloads = Vec::new();
    let mut sending = Vec::new();
    let mut mirrors = Vec::new();
    for space in list(&spaces) {
        for download in list(&space["downloads"]) {
            let file = &download["file"];
            let path = if download["kind"] == "share" { &file["relPath"] } else { &file["path"] };
            let size = file["size"].as_u64().unwrap_or(0);
            let remaining = remaining(file);
            downloads.push(json!({
                "id": file["transferId"],
                "space": space["spaceId"],
                "folder": download["folder"],
                "path": path,
                "size": size,
                "remaining": remaining,
                "status": file["status"],
                "error": file["errorCode"],
            }));
        }
        for serve in list(&space["serving"]) {
            sending.push(json!({ "space": space["spaceId"], "path": serve["path"], "to": list(&serve["peers"]).len(), "sent": serve["bytes"], "total": serve["total"] }));
        }
        for mirror in list(&space["mirrors"]) {
            mirrors.push(json!({ "space": space["spaceId"], "folder": mirror["name"], "owner": mirror["ownerName"], "state": mirror["state"], "error": mirror["faultCode"] }));
        }
    }
    let mut said = Vec::new();
    if !downloads.is_empty() {
        let cells = downloads.iter().map(|d| vec![text(&d["path"]), bytes(d["size"].as_u64().unwrap_or(0)), bytes(d["remaining"].as_u64().unwrap_or(0)), text(&d["status"]), text(&d["id"])]).collect::<Vec<_>>();
        said.push(table(&["DOWNLOADING", "SIZE", "LEFT", "STATUS", "ID"], &cells));
    }
    if !sending.is_empty() {
        let cells = sending.iter().map(|s| vec![text(&s["path"]), format!("{} of {}", bytes(s["sent"].as_u64().unwrap_or(0)), bytes(s["total"].as_u64().unwrap_or(0))), match s["to"].as_u64() { Some(1) => "1 person".to_string(), _ => format!("{} people", s["to"]) }]).collect::<Vec<_>>();
        said.push(table(&["SENDING", "PROGRESS", "TO"], &cells));
    }
    if !mirrors.is_empty() {
        let cells = mirrors.iter().map(|m| vec![text(&m["folder"]), text(&m["owner"]), text(&m["state"])]).collect::<Vec<_>>();
        said.push(table(&["MIRRORING", "FROM", "STATE"], &cells));
    }
    let said = if said.is_empty() { "Nothing is moving.".to_string() } else { said.join("\n\n") };
    Ok(Output::new(json!({ "downloads": downloads, "sending": sending, "mirrors": mirrors }), said))
}

fn counted(answer: &Value, what: &str) -> Output {
    let count = answer["count"].as_u64().unwrap_or(0);
    Output::new(json!({ "count": count }), format!("{what} {count} downloads."))
}

pub fn run(ctx: &mut Ctx, command: Command) -> Result<Output, Failure> {
    match command {
        Command::List { follow: true } => follow(ctx, snapshot),
        Command::List { follow: false } => snapshot(ctx),
        Command::PauseAll => Ok(counted(&ctx.call(&ops::TRANSFERS_PAUSE_ALL, json!({}))?, "Paused")),
        Command::ResumeAll => Ok(counted(&ctx.call(&ops::TRANSFERS_RESUME_ALL, json!({}))?, "Resumed")),
        Command::Pause { id } => {
            ctx.call(&ops::FILES_PAUSE_DOWNLOAD, json!({ "transferId": id }))?;
            Ok(Output::new(json!({ "id": id, "paused": true }), "Paused."))
        }
        Command::Cancel { id } => {
            ctx.call(&ops::FILES_CANCEL_DOWNLOAD, json!({ "transferId": id }))?;
            Ok(Output::new(json!({ "id": id, "cancelled": true }), "Cancelled."))
        }
        Command::CancelFolder { space, folder } => {
            let space = find_space(ctx, &space)?;
            let share = find_share(ctx, &text(&space["spaceId"]), &folder)?;
            ctx.call(&ops::FILES_CANCEL_DOWNLOADS, json!({ "spaceId": space["spaceId"], "shareId": share["id"] }))?;
            Ok(Output::new(json!({ "folder": share["id"], "cancelled": true }), "Cancelled the folder's downloads."))
        }
        Command::CancelAdding { space, name } => {
            let space = find_space(ctx, &space)?;
            let path = if name.starts_with('/') { name } else { format!("/{name}") };
            ctx.call(&ops::FILES_CANCEL_PUBLISH, json!({ "spaceId": space["spaceId"], "path": path }))?;
            Ok(Output::new(json!({ "path": path, "cancelled": true }), format!("Stopped adding {path}.")))
        }
        Command::Rates { window } => {
            let samples = ctx.call(&ops::TRANSFERS_RATES, json!({ "window": window }))?;
            let rows: Vec<Value> = list(&samples).iter().map(|s| json!({ "at": s["t"], "down": s["down"], "up": s["up"] })).collect();
            let peak = |field: &str| rows.iter().filter_map(|row| row[field].as_f64()).fold(0.0, f64::max) as u64;
            let last = rows.last().cloned().unwrap_or(json!({ "down": 0, "up": 0 }));
            let now = |field: &str| last[field].as_f64().unwrap_or(0.0) as u64;
            let said = format!("Down {}/s (peak {}/s), up {}/s (peak {}/s).", bytes(now("down")), bytes(peak("down")), bytes(now("up")), bytes(peak("up")));
            Ok(Output::new(json!({ "window": window, "samples": rows }), said))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // REGRESSION (FIX-CLI-REMAINING: `remaining` was what had arrived, not what is left)
    #[test]
    fn remaining_is_what_is_left() {
        assert_eq!(remaining(&json!({ "size": 1000, "pendingBytes": 250 })), 750);
        assert_eq!(remaining(&json!({ "size": 1000 })), 1000, "nothing arrived yet");
        assert_eq!(remaining(&json!({ "size": 1000, "pendingBytes": 1200 })), 0, "never below nothing");
    }
}
