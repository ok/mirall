use super::{find_space, list, pick, text};
use crate::ctx::Ctx;
use crate::failure::Failure;
use crate::ops;
use crate::output::{bytes, lines, table, when_or, Output};
use serde_json::{json, Value};

#[derive(clap::Subcommand)]
pub enum Command {
    /// List the spaces on this computer
    List,
    /// One space, with its members and its size
    Show { space: String },
    /// Create a space
    Create {
        name: String,
        #[arg(long)]
        icon: Option<String>,
    },
    /// Join a space with an invite code
    Join {
        /// The invite code or link
        code: Option<String>,
        /// Read the invite code from standard input
        #[arg(long, conflicts_with = "code")]
        code_stdin: bool,
        /// The name to show for the space until its own arrives
        #[arg(long)]
        name: Option<String>,
    },
    /// Leave a space
    Leave {
        space: String,
        /// Do not ask to confirm
        #[arg(long)]
        yes: bool,
    },
    /// Rename a space
    Rename { space: String, name: String },
    /// Change a space's icon or the folder its downloads land in
    Set {
        space: String,
        #[arg(long)]
        icon: Option<String>,
        #[arg(long, value_name = "FOLDER")]
        download_folder: Option<String>,
    },
    /// Mark a space as a favorite, or take the mark away
    Favorite { space: String },
    /// Spaces this computer was removed from
    Removed,
    /// Dismiss the notice of a space this computer was removed from
    Dismiss { space: String },
}

fn brief(space: &Value) -> Value {
    json!({
        "id": space["spaceId"],
        "name": space["name"],
        "status": space["status"].as_str().unwrap_or("approved"),
        "members": space["memberCount"].as_u64().unwrap_or_else(|| list(&space["members"]).len() as u64),
        "pendingRequests": space["pendingCount"].as_u64().unwrap_or(0),
        "favorite": space["favorite"] == true,
        "downloadFolder": space["downloadFolder"],
    })
}

fn changed(space: &Value, said: String) -> Output {
    Output::new(json!({ "id": space["spaceId"], "name": space["name"], "status": space["status"].as_str().unwrap_or("approved"), "downloadFolder": space["downloadFolder"] }), said)
}

pub fn run(ctx: &mut Ctx, command: Command) -> Result<Output, Failure> {
    match command {
        Command::List => {
            let spaces = ctx.call(&ops::SPACES_LIST, json!({}))?;
            let rows: Vec<Value> = list(&spaces).iter().map(brief).collect();
            let cells = rows.iter().map(|row| vec![text(&row["name"]), row["members"].to_string(), text(&row["status"]), text(&row["id"])]).collect::<Vec<_>>();
            let said = if rows.is_empty() { "No spaces.".to_string() } else { table(&["NAME", "MEMBERS", "STATUS", "ID"], &cells) };
            Ok(Output::new(json!(rows), said))
        }
        Command::Show { space } => {
            let space = find_space(ctx, &space)?;
            let storage = ctx.call(&ops::SPACE_STORAGE_SUMMARY, json!({ "spaceId": space["spaceId"] }))?;
            let mut result = brief(&space);
            result["created"] = space["created"].clone();
            result["storage"] = json!({ "totalBytes": storage["totalBytes"], "onDeviceBytes": storage["onDeviceBytes"], "complete": storage["complete"] });
            let said = lines(&[
                ("Name", text(&space["name"])),
                ("Id", text(&space["spaceId"])),
                ("Status", text(&result["status"])),
                ("Members", result["members"].to_string()),
                ("Downloads", text(&space["downloadFolder"])),
                ("Size", format!("{}, {} on this computer", bytes(storage["totalBytes"].as_u64().unwrap_or(0)), bytes(storage["onDeviceBytes"].as_u64().unwrap_or(0)))),
            ]);
            Ok(Output::new(result, said))
        }
        Command::Create { name, icon } => {
            let space = ctx.call(&ops::SPACE_CREATE, json!({ "name": name, "icon": icon }))?;
            Ok(changed(&space, format!("Created the space \"{}\" ({}).", text(&space["name"]), text(&space["spaceId"]))))
        }
        Command::Join { code, code_stdin, name } => {
            let code = match code {
                Some(code) => code,
                None if code_stdin => ctx.term.stdin_line().map_err(|err| Failure::failed(format!("Could not read the invite code: {err}")))?,
                None => return Err(Failure::usage("Give the invite code, or pass --code-stdin and send it on standard input.")),
            };
            let space = ctx.call(&ops::SPACE_JOIN, json!({ "inviteCode": code.trim(), "name": name }))?;
            let said = match space["status"].as_str() {
                Some("pending") => format!("Asked to join \"{}\". An owner has to approve the request.", text(&space["name"])),
                _ => format!("Joined \"{}\".", text(&space["name"])),
            };
            Ok(changed(&space, said))
        }
        Command::Leave { space, yes } => {
            let space = find_space(ctx, &space)?;
            ctx.confirm(&format!("Leave \"{}\"? Its files stay on this computer; you stop sharing into it.", text(&space["name"])), yes, "--yes")?;
            ctx.call(&ops::SPACE_LEAVE, json!({ "spaceId": space["spaceId"] }))?;
            Ok(Output::new(json!({ "id": space["spaceId"], "name": space["name"], "left": true }), format!("Left \"{}\".", text(&space["name"]))))
        }
        Command::Rename { space, name } => {
            let space = find_space(ctx, &space)?;
            let updated = ctx.call(&ops::SPACE_UPDATE, json!({ "spaceId": space["spaceId"], "name": name }))?;
            if updated.is_null() {
                return Err(Failure::failed("That space isn't on this computer any more."));
            }
            Ok(changed(&updated, format!("Renamed to \"{}\".", text(&updated["name"]))))
        }
        Command::Set { space, icon, download_folder } => {
            if icon.is_none() && download_folder.is_none() {
                return Err(Failure::usage("Give --icon, --download-folder, or both."));
            }
            let folder = download_folder.as_deref().map(super::absolute).transpose()?;
            let space = find_space(ctx, &space)?;
            let updated = ctx.call(&ops::SPACE_UPDATE, json!({ "spaceId": space["spaceId"], "icon": icon, "downloadFolder": folder }))?;
            if updated.is_null() {
                return Err(Failure::failed("That space isn't on this computer any more."));
            }
            Ok(changed(&updated, format!("Updated \"{}\".", text(&updated["name"]))))
        }
        Command::Favorite { space } => {
            let space = find_space(ctx, &space)?;
            let favorite = space["favorite"] != true;
            ctx.call(&ops::SPACE_TOGGLE_FAVORITE, json!({ "spaceId": space["spaceId"] }))?;
            let said = if favorite { format!("\"{}\" is a favorite now.", text(&space["name"])) } else { format!("\"{}\" is no longer a favorite.", text(&space["name"])) };
            Ok(Output::new(json!({ "id": space["spaceId"], "name": space["name"], "favorite": favorite }), said))
        }
        Command::Removed => {
            let removed = ctx.call(&ops::SPACES_REMOVED, json!({}))?;
            let rows: Vec<Value> = list(&removed).iter().map(|space| json!({ "id": space["spaceId"], "name": space["name"], "at": space["at"], "removedBy": space["removedBy"]["displayName"] })).collect();
            let cells = rows.iter().map(|row| vec![text(&row["name"]), when_or(&row["at"], ""), text(&row["removedBy"]), text(&row["id"])]).collect::<Vec<_>>();
            let said = if rows.is_empty() { "This computer was removed from no space.".to_string() } else { table(&["NAME", "REMOVED", "BY", "ID"], &cells) };
            Ok(Output::new(json!(rows), said))
        }
        Command::Dismiss { space } => {
            let removed = ctx.call(&ops::SPACES_REMOVED, json!({}))?;
            let space = pick("removed space", &space, list(&removed), "spaceId", &["name"])?;
            ctx.call(&ops::SPACE_DISMISS_REMOVED, json!({ "spaceId": space["spaceId"] }))?;
            Ok(Output::new(json!({ "id": space["spaceId"], "name": space["name"], "dismissed": true }), format!("Dismissed \"{}\".", text(&space["name"]))))
        }
    }
}
