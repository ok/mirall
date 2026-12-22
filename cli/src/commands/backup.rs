use super::{absolute, list, service, text};
use crate::ctx::Ctx;
use crate::failure::Failure;
use crate::ops;
use crate::output::{lines, table, when_or, Output};
use serde_json::{json, Value};

#[derive(clap::Subcommand)]
pub enum Command {
    /// Whether the backup is set up and when it last ran
    Status,
    /// Whether a folder can hold the backup
    CheckFolder { folder: String },
    /// Set the backup up: a folder for it and a passphrase for its recovery key
    Setup {
        folder: String,
        /// Read the passphrase from standard input
        #[arg(long)]
        passphrase_stdin: bool,
        /// Go on when the folder is on the same disk as Mirall's data
        #[arg(long)]
        same_disk: bool,
    },
    /// Back up now
    Run,
    /// Turn the backup off; what was backed up stays in its folder
    TurnOff {
        /// Do not ask to confirm
        #[arg(long)]
        yes: bool,
    },
    /// Move the backup to another folder that holds it
    Folder { folder: String },
    /// Turn the reminders to check the recovery key on or off
    Reminders {
        #[arg(value_parser = ["on", "off"])]
        state: String,
    },
    /// Replace the recovery key with one under a new passphrase
    NewKey {
        #[arg(long)]
        passphrase_stdin: bool,
    },
    /// Check that a passphrase opens the recovery key
    CheckKey {
        #[arg(long)]
        passphrase_stdin: bool,
    },
    /// What a folder holds, without a passphrase
    Peek { folder: String },
    /// The backups in a folder that can be restored
    Snapshots {
        folder: String,
        #[arg(long)]
        passphrase_stdin: bool,
    },
    /// Restore a backup onto this computer
    #[command(long_about = "Restore a backup onto this computer. An identity must run on one computer only: restoring while the computer that made the backup still runs Mirall splits it for everyone you share with. The command asks to confirm that the old computer is gone, or takes --old-computer-gone.")]
    Restore {
        folder: String,
        /// The backup to restore, as `backup snapshots` names it; unless given, the newest that does not hold less than an earlier one
        #[arg(long)]
        snapshot: Option<String>,
        #[arg(long)]
        passphrase_stdin: bool,
        /// State that the computer that made the backup no longer runs Mirall
        #[arg(long)]
        old_computer_gone: bool,
        /// Restart the back end when the restore waits for that
        #[arg(long)]
        restart: bool,
        /// With --restart, do not ask while transfers are moving
        #[arg(long, requires = "restart")]
        force: bool,
    },
}

fn status_output(status: &Value, lead: &str) -> Output {
    let result = json!({
        "state": status["state"],
        "folder": status["folder"],
        "lastSuccessAt": status["lastSuccessAt"],
        "lastError": status["lastError"],
        "verdict": status["verdict"],
        "verdictReason": status["verdictReason"],
        "keyInFolder": status["key"]["inFolder"],
        "keyCheckedAt": status["key"]["checkedAt"],
        "reminders": status["key"]["reminders"],
    });
    let mut rows = vec![("Backup", text(&status["state"]))];
    if !status["folder"].is_null() {
        rows.push(("Folder", text(&status["folder"])));
        rows.push(("Last backup", when_or(&status["lastSuccessAt"], "never")));
    }
    if let Some(code) = status["lastError"].as_str() {
        rows.push(("Last error", crate::error_text::for_code(code, "")));
    }
    if let Some(verdict) = status["verdict"].as_str() {
        rows.push(("Protection", match status["verdictReason"].as_str() {
            Some(reason) => format!("{verdict} ({reason})"),
            None => verdict.to_string(),
        }));
    }
    let said = if lead.is_empty() { lines(&rows) } else { format!("{lead}\n{}", lines(&rows)) };
    Output::new(result, said)
}

fn snapshot_rows(inspected: &Value) -> Vec<Value> {
    list(&inspected["snapshots"])
        .iter()
        .map(|s| json!({ "name": s["name"], "createdAt": s["createdAt"], "spaces": s["spaces"], "appVersion": s["appVersion"], "suspect": !s["suspect"].is_null(), "beforeLoss": s["beforeLoss"] == true }))
        .collect()
}

fn newest<'a>(rows: impl Iterator<Item = &'a Value>) -> Option<&'a Value> {
    rows.max_by(|a, b| a["createdAt"].as_str().unwrap_or_default().cmp(b["createdAt"].as_str().unwrap_or_default()))
}

// The newest backup that was not found to hold less than an earlier one, or the newest of all.
fn preferred(rows: &[Value]) -> Option<&Value> {
    newest(rows.iter().filter(|row| row["suspect"] != true)).or_else(|| newest(rows.iter()))
}

fn snapshot_note(row: &Value) -> &'static str {
    match (row["suspect"] == true, row["beforeLoss"] == true) {
        (true, _) => "holds less than an earlier one",
        (false, true) => "the last one before that loss",
        (false, false) => "",
    }
}

pub fn run(ctx: &mut Ctx, command: Command) -> Result<Output, Failure> {
    match command {
        Command::Status => Ok(status_output(&ctx.call(&ops::BACKUP_STATUS, json!({}))?, "")),
        Command::CheckFolder { folder } => {
            let folder = absolute(&folder)?;
            let checked = ctx.call(&ops::BACKUP_CHECK_FOLDER, json!({ "folder": folder }))?;
            if checked.is_null() {
                return Err(Failure::failed(format!("{folder} is not a folder.")));
            }
            let said = match (checked["otherFiles"] == true, checked["sameDisk"] == true) {
                (true, _) => "This folder holds other files. A backup needs an empty folder, or one that already holds this backup.",
                (false, true) => "This folder can hold the backup, but it is on the same disk as Mirall's data: a failure of that disk takes both.",
                (false, false) => "This folder can hold the backup.",
            };
            Ok(Output::new(json!({ "folder": checked["folder"], "sameDisk": checked["sameDisk"], "otherFiles": checked["otherFiles"] }), said))
        }
        Command::Setup { folder, passphrase_stdin, same_disk } => {
            let folder = absolute(&folder)?;
            let checked = ctx.call(&ops::BACKUP_CHECK_FOLDER, json!({ "folder": folder }))?;
            if checked.is_null() {
                return Err(Failure::failed(format!("{folder} is not a folder.")));
            }
            if checked["otherFiles"] == true {
                return Err(Failure::Backend { code: "BACKUP_TARGET_NOT_EMPTY".into(), message: String::new() });
            }
            if checked["sameDisk"] == true {
                ctx.confirm("This folder is on the same disk as Mirall's data: a failure of that disk takes both. Use it anyway?", same_disk, "--same-disk")?;
            }
            let passphrase = ctx.new_secret("Passphrase for the recovery key", passphrase_stdin, "--passphrase-stdin")?;
            ctx.term.working("Setting the backup up and making the first backup. This can take a while.");
            let status = ctx.call(&ops::BACKUP_SETUP, json!({ "folder": folder, "passphrase": passphrase }))?;
            Ok(status_output(&status, "The backup is set up. Keep the passphrase: without it the backup cannot be restored."))
        }
        Command::Run => {
            ctx.term.working("Backing up. This can take a while.");
            let status = ctx.call(&ops::BACKUP_RUN, json!({}))?;
            if status["state"] == "off" {
                return Err(Failure::failed("No backup is set up. Set one up with: mirall backup setup"));
            }
            match status["lastError"].as_str() {
                Some(code) => Err(Failure::Backend { code: code.into(), message: String::new() }),
                None => Ok(status_output(&status, "")),
            }
        }
        Command::TurnOff { yes } => {
            ctx.confirm("Turn the backup off? What was backed up stays in its folder.", yes, "--yes")?;
            Ok(status_output(&ctx.call(&ops::BACKUP_TURN_OFF, json!({}))?, ""))
        }
        Command::Folder { folder } => {
            let folder = absolute(&folder)?;
            Ok(status_output(&ctx.call(&ops::BACKUP_CONFIGURE, json!({ "folder": folder }))?, ""))
        }
        Command::Reminders { state } => Ok(status_output(&ctx.call(&ops::BACKUP_REMINDERS, json!({ "enabled": state == "on" }))?, "")),
        Command::NewKey { passphrase_stdin } => {
            let passphrase = ctx.new_secret("New passphrase for the recovery key", passphrase_stdin, "--passphrase-stdin")?;
            Ok(status_output(&ctx.call(&ops::BACKUP_NEW_KEY, json!({ "passphrase": passphrase }))?, "The recovery key is replaced. The old passphrase no longer opens the backup."))
        }
        Command::CheckKey { passphrase_stdin } => {
            let passphrase = ctx.secret("Passphrase", passphrase_stdin, "--passphrase-stdin")?;
            Ok(status_output(&ctx.call(&ops::BACKUP_CHECK_KEY, json!({ "passphrase": passphrase }))?, "The passphrase opens the recovery key."))
        }
        Command::Peek { folder } => {
            let folder = absolute(&folder)?;
            let peek = ctx.call_locked_too(&ops::BACKUP_PEEK, json!({ "folder": folder }))?;
            let said = if peek["backup"] == true { format!("A Mirall backup, last written {}.", peek["lastBackupAt"].as_str().unwrap_or("at an unknown time")) } else { "No Mirall backup is in this folder.".to_string() };
            Ok(Output::new(json!({ "backup": peek["backup"], "keyCreatedAt": peek["keyCreatedAt"], "lastBackupAt": peek["lastBackupAt"] }), said))
        }
        Command::Snapshots { folder, passphrase_stdin } => {
            let folder = absolute(&folder)?;
            let passphrase = ctx.secret("Passphrase", passphrase_stdin, "--passphrase-stdin")?;
            let inspected = ctx.call_locked_too(&ops::BACKUP_INSPECT, json!({ "folder": folder, "passphrase": passphrase }))?;
            let rows = snapshot_rows(&inspected);
            let cells = rows.iter().map(|row| vec![text(&row["name"]), text(&row["createdAt"]), row["spaces"].as_u64().map_or(String::new(), |n| n.to_string()), text(&row["appVersion"]), snapshot_note(row).to_string()]).collect::<Vec<_>>();
            let mut said = if rows.is_empty() { "This folder holds no backup that can be restored.".to_string() } else { table(&["BACKUP", "MADE", "SPACES", "VERSION", "NOTE"], &cells) };
            if !inspected["otherComputerAt"].is_null() {
                said.push_str(&format!("\nAnother computer last backed up into this folder at {}.", when_or(&inspected["otherComputerAt"], "")));
            }
            Ok(Output::new(json!({ "snapshots": rows, "otherComputerAt": inspected["otherComputerAt"] }), said))
        }
        Command::Restore { folder, snapshot, passphrase_stdin, old_computer_gone, restart, force } => {
            let folder = absolute(&folder)?;
            let passphrase = ctx.secret("Passphrase", passphrase_stdin, "--passphrase-stdin")?;
            let inspected = ctx.call_locked_too(&ops::BACKUP_INSPECT, json!({ "folder": folder, "passphrase": passphrase }))?;
            let rows = snapshot_rows(&inspected);
            let chosen = match &snapshot {
                Some(name) => rows.iter().find(|row| row["name"] == name.as_str()).ok_or_else(|| Failure::failed(format!("This folder holds no backup named \"{name}\". See: mirall backup snapshots")))?,
                None => preferred(&rows).ok_or_else(|| Failure::failed("This folder holds no backup that can be restored."))?,
            };
            let made = text(&chosen["createdAt"]);
            let passed_over = match newest(rows.iter()) {
                Some(row) if snapshot.is_none() && row["name"] != chosen["name"] => {
                    format!("\nThe newest backup, of {}, holds less than an earlier one and was passed over. To restore it, pass --snapshot {}.", text(&row["createdAt"]), text(&row["name"]))
                }
                _ => String::new(),
            };
            let other = match inspected["otherComputerAt"].as_u64() {
                Some(at) => format!("Another computer last backed up into this folder at {}. ", crate::output::when(at)),
                None => String::new(),
            };
            ctx.confirm(&format!("{other}An identity must run on one computer only. Is the computer that made this backup gone, or Mirall removed from it?"), old_computer_gone, "--old-computer-gone")?;
            // A locked back end puts the backup in place before it answers; an unused identity's data is
            // open, so there it waits for the next start.
            let in_place = ctx.greeting()?.locked();
            ctx.term.working("Restoring. This can take a while.");
            let answer = ctx.call_locked_too(&ops::BACKUP_RESTORE, json!({ "folder": folder, "passphrase": passphrase, "snapshot": chosen["name"], "oldComputerGone": true }))?;
            if !in_place && restart {
                service::restart(ctx, force).map_err(|err| Failure::failed(format!("The backup of {made} is ready and takes effect at the next start, but the restart failed: {}", err.message())))?;
            }
            let restored = in_place || restart;
            let said = if restored {
                format!("Restored the backup of {made}. Mirall now checks with the people you share with; see mirall status.")
            } else {
                format!("The backup of {made} is ready and replaces this computer's data at the next start. Setting a name before that drops it.")
            };
            let result = json!({ "restored": restored, "snapshot": chosen["name"], "appSettingsWaiting": !answer["settings"].is_null() });
            let mut output = Output::new(result, said + &passed_over);
            output.restart_required = !restored;
            Ok(output)
        }
    }
}
