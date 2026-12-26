use super::{absolute, find_share, find_space, list, text};
use crate::ctx::Ctx;
use crate::failure::Failure;
use crate::ops;
use crate::output::{bytes, lines, table, when_or, Output};
use serde_json::{json, Value};

#[derive(clap::Subcommand)]
pub enum Command {
    /// The folders and single files shared in a space
    List { space: String },
    /// The files of a shared folder, or the single files of a space when no folder is named
    Files {
        space: String,
        folder: Option<String>,
        /// Only this folder inside the shared folder
        #[arg(long, requires = "folder")]
        dir: Option<String>,
        /// Only names that contain this text
        #[arg(long, requires = "dir")]
        filter: Option<String>,
        #[arg(long, default_value_t = 500)]
        limit: u64,
        #[arg(long, default_value_t = 0)]
        offset: u64,
    },
    /// One shared folder: its size, where it is on this computer, and who mirrors it
    Info { space: String, folder: String },
    /// Who downloaded which of your files in a space
    Recipients { space: String },
    /// Download files of a shared folder: the paths named, the folders given with --dir, or all of it
    Download {
        space: String,
        folder: String,
        paths: Vec<String>,
        /// Everything below this folder inside the shared folder
        #[arg(long, conflicts_with = "paths")]
        dir: Vec<String>,
        /// Where the files land; the space's download folder unless given
        #[arg(long, value_name = "FOLDER")]
        to: Option<String>,
    },
    /// Share a folder of this computer, or change one you share
    #[command(subcommand)]
    Folder(FolderCommand),
    /// Share single files, or change ones you share
    #[command(subcommand)]
    File(FileCommand),
    /// Keep a full copy of someone's shared folder on this computer
    #[command(subcommand)]
    Mirror(MirrorCommand),
}

#[derive(clap::Subcommand)]
pub enum FolderCommand {
    /// Share a folder into a space
    Add {
        space: String,
        path: String,
        /// The name the others see; the folder's own name unless given
        #[arg(long)]
        name: Option<String>,
        /// Leave out what matches this pattern (may be given more than once)
        #[arg(long)]
        ignore: Vec<String>,
        /// Show what would be shared and share nothing
        #[arg(long)]
        preview: bool,
    },
    /// Stop sharing a folder; the folder on disk stays
    Remove {
        space: String,
        folder: String,
        /// Do not ask to confirm
        #[arg(long)]
        yes: bool,
    },
    /// Change the name the others see
    Rename { space: String, folder: String, name: String },
    /// Tell Mirall where a shared folder now is on disk
    Moved { space: String, folder: String, path: String },
    /// Give a folder you share, and that has no place on this computer yet, its place
    Attach {
        space: String,
        folder: String,
        path: String,
        #[arg(long)]
        ignore: Vec<String>,
    },
    /// How far Mirall is with reading the folder's files
    Indexing { space: String, folder: String },
    /// Pause reading the folder's files
    Pause { space: String, folder: String },
    /// Go on reading the folder's files
    Resume { space: String, folder: String },
    /// After restoring a backup: stop sharing the files that have not been copied back
    RemoveMissing {
        space: String,
        folder: String,
        /// Do not ask to confirm
        #[arg(long)]
        yes: bool,
    },
}

#[derive(clap::Subcommand)]
pub enum FileCommand {
    /// Share single files into a space
    Add {
        space: String,
        #[arg(required = true)]
        paths: Vec<String>,
    },
    /// Stop sharing a single file
    Remove { space: String, name: String },
    /// Tell Mirall where a single file you share now is on disk
    Moved { space: String, name: String, path: String },
    /// Download single files others share
    Download {
        space: String,
        #[arg(required = true)]
        names: Vec<String>,
        /// Whose files, when several members share one of the same name
        #[arg(long, value_name = "MEMBER")]
        from: Option<String>,
        /// Where the files land; the space's download folder unless given
        #[arg(long, value_name = "FOLDER")]
        to: Option<String>,
    },
}

#[derive(clap::Subcommand)]
pub enum MirrorCommand {
    /// Start mirroring a shared folder into a folder of this computer
    Add {
        space: String,
        folder: String,
        path: String,
        /// Show what would be downloaded and start nothing
        #[arg(long)]
        preview: bool,
    },
    /// Stop mirroring; what was downloaded stays
    Remove { space: String, folder: String },
    /// Pause a mirror
    Pause { space: String, folder: String },
    /// Go on with a paused mirror
    Resume { space: String, folder: String },
    /// Try again after a mirror stopped on an error
    Retry { space: String, folder: String },
    /// Move a mirror to another folder of this computer
    Move {
        space: String,
        folder: String,
        path: String,
        /// Show what the move would do and move nothing
        #[arg(long)]
        preview: bool,
    },
}

struct Place {
    space: Value,
    share: Value,
}

impl Place {
    fn find(ctx: &mut Ctx, space: &str, folder: &str) -> Result<Place, Failure> {
        let space = find_space(ctx, space)?;
        let share = find_share(ctx, &text(&space["spaceId"]), folder)?;
        Ok(Place { space, share })
    }

    fn ids(&self) -> Value {
        json!({ "spaceId": self.space["spaceId"], "shareId": self.share["id"] })
    }

    fn with_owner(&self) -> Value {
        json!({ "spaceId": self.space["spaceId"], "shareId": self.share["id"], "ownerKey": self.share["owner"] })
    }

    fn name(&self) -> String {
        shown_name(&self.share)
    }
}

fn shown_name(share: &Value) -> String {
    share["displayName"].as_str().or(share["name"].as_str()).unwrap_or_default().to_string()
}

fn with(mut base: Value, extra: Value) -> Value {
    if let (Some(base), Some(extra)) = (base.as_object_mut(), extra.as_object()) {
        base.extend(extra.clone());
    }
    base
}

fn advisories(answer: &Value) -> Value {
    json!(list(&answer["advisories"]).iter().map(|a| json!({ "code": a["code"], "message": a["message"] })).collect::<Vec<_>>())
}

fn advisory_lines(advisories: &Value) -> String {
    list(advisories).iter().map(|a| format!("\nNote: {}", text(&a["message"]))).collect()
}

fn preview_result(preview: &Value, advice: Value) -> Output {
    let files = preview["totalFiles"].as_u64().unwrap_or_else(|| list(&preview["perFile"]).len() as u64);
    let result = json!({
        "preview": true,
        "files": files,
        "bytes": preview["totalBytes"],
        "toUpload": preview["toUpload"],
        "toDownload": preview["toDownload"],
        "conflicts": preview["conflicts"],
        "alreadyThere": preview["existingAtDestination"],
        "overFileLimit": preview["overFileLimit"] == true,
        "complete": preview["complete"],
        "advisories": advice,
    });
    let mut said = format!("{files} files, {}", bytes(preview["totalBytes"].as_u64().unwrap_or(0)));
    if preview["conflicts"].as_u64().unwrap_or(0) > 0 {
        said.push_str(&format!(", {} of them differ from files already there", preview["conflicts"]));
    }
    if preview["overFileLimit"] == true {
        said.push_str(&format!(". That is over the limit of {} files for one shared folder", preview["fileLimit"]));
    }
    said.push_str(". Nothing was changed.");
    said.push_str(&advisory_lines(&result["advisories"]));
    Output::new(result, said)
}

fn file_row(name: &Value, file: &Value) -> Value {
    json!({ "path": name, "size": file["size"], "status": file["status"], "localPath": file["localPath"] })
}

fn file_table(rows: &[Value]) -> String {
    let cells = rows.iter().map(|row| vec![text(&row["path"]), bytes(row["size"].as_u64().unwrap_or(0)), text(&row["status"])]).collect::<Vec<_>>();
    table(&["PATH", "SIZE", "STATUS"], &cells)
}

fn batch(answer: &Value) -> Output {
    if answer["mirrored"] == true {
        return Output::new(json!({ "mirrored": true }), "This folder is mirrored here: its files arrive on their own.");
    }
    let n = |field: &str| answer[field].as_u64().unwrap_or(0);
    let mut result = json!({ "started": n("started"), "alreadyHere": n("alreadyHere"), "waitingOnOwner": n("waitingOnOwner"), "removed": n("removed"), "failed": n("failed") });
    let mut said = format!("{} started, {} already here, {} waiting for the owner to connect, {} no longer shared, {} failed. Watch them with: mirall transfers list --follow", n("started"), n("alreadyHere"), n("waitingOnOwner"), n("removed"), n("failed"));
    if n("preparing") > 0 {
        result["preparing"] = json!(n("preparing"));
        said.push_str(&format!("\n{} files are still being read by their owner and are not part of this download. Ask again once they are ready.", n("preparing")));
    }
    if answer["cancelled"] == true {
        result["cancelled"] = json!(true);
        said.push_str("\nThe download was cancelled before all of its files were reached.");
    }
    Output::new(result, said)
}

fn mount_result(place: &Place, answer: &Value, verb: &str) -> Output {
    let mount = &answer["mount"];
    let advice = advisories(answer);
    let said = format!("{verb} \"{}\" at {}.{}", place.name(), text(&mount["mountPath"]), advisory_lines(&advice));
    Output::new(json!({ "id": place.share["id"], "name": place.name(), "path": mount["mountPath"], "status": mount["status"], "advisories": advice }), said)
}

pub fn run(ctx: &mut Ctx, command: Command) -> Result<Output, Failure> {
    match command {
        Command::List { space } => {
            let space = find_space(ctx, &space)?;
            let in_space = json!({ "spaceId": space["spaceId"] });
            let me = ctx.call(&ops::PROFILE_GET, json!({}))?;
            let shares = ctx.call(&ops::SHARE_LIST, in_space.clone())?;
            let mounts = ctx.call(&ops::MOUNTS_LIST_ALL, json!({}))?;
            let files = ctx.call(&ops::FILES_LIST, in_space.clone())?;
            let members = ctx.call(&ops::SPACE_MEMBERS, in_space)?;
            let owner_name = |key: &Value| list(&members).iter().find(|m| &m["publicKey"] == key).map_or(Value::Null, |m| m["displayName"].clone());
            let folders: Vec<Value> = list(&shares)
                .iter()
                .map(|share| {
                    let mount = list(&mounts).iter().find(|m| m["shareId"] == share["id"] && m["spaceId"] == space["spaceId"]);
                    json!({
                        "id": share["id"],
                        "name": shown_name(share),
                        "owner": share["owner"],
                        "ownerName": owner_name(&share["owner"]),
                        "mine": share["owner"] == me["personKey"],
                        "path": mount.map_or(Value::Null, |m| m["mountPath"].clone()),
                        "status": mount.map_or(Value::Null, |m| m["status"].clone()),
                    })
                })
                .collect();
            let singles: Vec<Value> = list(&files["entries"]).iter().map(|file| with(file_row(&file["path"], file), json!({ "owner": file["owner"]["publicKey"], "ownerName": file["owner"]["displayName"] }))).collect();
            let mut said = Vec::new();
            if !folders.is_empty() {
                let cells = folders.iter().map(|f| vec![text(&f["name"]), text(&f["ownerName"]), text(&f["status"]), text(&f["path"]), text(&f["id"])]).collect::<Vec<_>>();
                said.push(table(&["FOLDER", "OWNER", "STATUS", "ON THIS COMPUTER", "ID"], &cells));
            }
            if !singles.is_empty() {
                let cells = singles.iter().map(|f| vec![text(&f["path"]), text(&f["ownerName"]), bytes(f["size"].as_u64().unwrap_or(0)), text(&f["status"])]).collect::<Vec<_>>();
                said.push(table(&["FILE", "OWNER", "SIZE", "STATUS"], &cells));
            }
            let said = if said.is_empty() { "Nothing is shared in this space.".to_string() } else { said.join("\n\n") };
            Ok(Output::new(json!({ "folders": folders, "files": singles }), said))
        }
        Command::Files { space, folder: None, .. } => {
            let space = find_space(ctx, &space)?;
            let files = ctx.call(&ops::FILES_LIST, json!({ "spaceId": space["spaceId"] }))?;
            let rows: Vec<Value> = list(&files["entries"]).iter().map(|file| file_row(&file["path"], file)).collect();
            let said = if rows.is_empty() { "No single files are shared in this space.".to_string() } else { file_table(&rows) };
            Ok(Output::new(json!({ "files": rows, "total": files["total"], "totalBytes": files["totalBytes"], "complete": files["complete"] }), said))
        }
        Command::Files { space, folder: Some(folder), dir: Some(dir), filter, limit, offset } => {
            let place = Place::find(ctx, &space, &folder)?;
            let inside = json!({ "dir": dir.trim_matches('/'), "filter": filter.unwrap_or_default() });
            let end = offset.saturating_add(limit);
            let mut page = |at: u64| ctx.call(&ops::SHARE_LIST_FOLDER, with(place.with_owner(), with(inside.clone(), json!({ "limit": (end - at).min(ops::FOLDER_PAGE), "offset": at }))));
            let mut listing = page(offset)?;
            let mut files = list(&listing["entries"]).to_vec();
            let mut complete = listing["complete"] == true;
            // By what was asked for, not by what came: a page leaves out a file that is gone by now.
            let mut at = offset.saturating_add(ops::FOLDER_PAGE);
            while at < end && at < listing["count"].as_u64().unwrap_or(0) {
                let next = page(at)?;
                files.extend_from_slice(list(&next["entries"]));
                complete &= next["complete"] == true;
                listing["count"] = next["count"].clone();
                at = at.saturating_add(ops::FOLDER_PAGE);
            }
            let folders: Vec<Value> = list(&listing["folders"]).iter().map(|f| json!({ "path": f["path"], "files": f["fileCount"], "bytes": f["totalBytes"] })).collect();
            let rows: Vec<Value> = files.iter().map(|file| file_row(&file["relPath"], file)).collect();
            let mut cells = folders.iter().map(|f| vec![format!("{}/", text(&f["path"])), bytes(f["bytes"].as_u64().unwrap_or(0)), format!("{} files", f["files"])]).collect::<Vec<_>>();
            cells.extend(rows.iter().map(|row| vec![text(&row["path"]), bytes(row["size"].as_u64().unwrap_or(0)), text(&row["status"])]));
            let mut said = if cells.is_empty() { "Nothing here.".to_string() } else { table(&["PATH", "SIZE", "STATUS"], &cells) };
            let count = listing["count"].as_u64().unwrap_or(0);
            if end < count {
                said.push_str(&format!("\nThis folder holds {count} files. Pass --offset {end} to see the next ones."));
            }
            Ok(Output::new(json!({ "dir": listing["dir"], "folders": folders, "files": rows, "total": listing["total"], "totalBytes": listing["totalBytes"], "count": count, "offset": offset, "complete": complete }), said))
        }
        Command::Files { space, folder: Some(folder), dir: None, .. } => {
            let place = Place::find(ctx, &space, &folder)?;
            let listing = ctx.call(&ops::SHARE_LIST_FILES, place.with_owner())?;
            let rows: Vec<Value> = list(&listing["entries"]).iter().map(|file| file_row(&file["relPath"], file)).collect();
            let mut said = if rows.is_empty() { "This folder holds no files.".to_string() } else { file_table(&rows) };
            if listing["truncated"] == true {
                said.push_str(&format!("\nShowing {} of {} files. Name a folder inside it with --dir to see the rest.", rows.len(), listing["total"]));
            }
            Ok(Output::new(json!({ "files": rows, "total": listing["total"], "totalBytes": listing["totalBytes"], "complete": listing["complete"], "truncated": listing["truncated"] == true }), said))
        }
        Command::Info { space, folder } => {
            let place = Place::find(ctx, &space, &folder)?;
            let me = ctx.call(&ops::PROFILE_GET, json!({}))?;
            let mine = place.share["owner"] == me["personKey"];
            let info = ctx.call(&ops::SHARE_FOLDER_INFO, place.with_owner())?;
            let mount = if mine { ctx.call(&ops::OWNED_FOLDER_GET, place.ids())? } else { ctx.call(&ops::FOREIGN_FOLDER_GET, place.ids())? };
            let mirrors = ctx.call(&ops::SPACE_MIRRORS, place.ids())?;
            let mirrored_by: Vec<Value> = list(&mirrors).iter().map(|m| json!({ "key": m["mirrorer"], "state": m["state"] })).collect();
            let result = json!({
                "id": place.share["id"],
                "name": place.name(),
                "owner": place.share["owner"],
                "mine": mine,
                "files": info["fileCount"],
                "bytes": info["totalBytes"],
                "complete": info["complete"],
                "path": mount["mountPath"],
                "status": mount["status"],
                "paused": if mine { mount["indexPaused"] == true } else { !mount.is_null() && mount["enabled"] == false },
                "lastError": mount["lastError"],
                "mirroredBy": mirrored_by,
            });
            let place_text = match (mount.is_null(), mine) {
                (true, true) => "not on this computer (mirall share folder attach)".to_string(),
                (true, false) => "not mirrored here".to_string(),
                (false, _) => format!("{} ({})", text(&mount["mountPath"]), mount["status"].as_str().unwrap_or("unknown")),
            };
            let said = lines(&[
                ("Folder", place.name()),
                ("Id", text(&place.share["id"])),
                ("Shared by", if mine { "you".to_string() } else { text(&place.share["owner"]) }),
                ("Size", format!("{} files, {}", info["fileCount"], bytes(info["totalBytes"].as_u64().unwrap_or(0)))),
                ("On this computer", place_text),
                ("Mirrored by", format!("{} members", list(&mirrors).len())),
            ]);
            Ok(Output::new(result, said))
        }
        Command::Recipients { space } => {
            let space = find_space(ctx, &space)?;
            let in_space = json!({ "spaceId": space["spaceId"] });
            let recipients = ctx.call(&ops::RECIPIENTS_LIST, in_space.clone())?;
            let members = ctx.call(&ops::SPACE_MEMBERS, in_space)?;
            let rows: Vec<Value> = list(&recipients)
                .iter()
                .map(|r| {
                    let name = list(&members).iter().find(|m| m["publicKey"] == r["personKey"]).map_or(Value::Null, |m| m["displayName"].clone());
                    json!({ "path": r["path"], "folder": r["shareId"], "key": r["personKey"], "name": name, "at": r["ts"] })
                })
                .collect();
            let cells = rows.iter().map(|row| vec![text(&row["path"]), text(&row["name"]), when_or(&row["at"], "")]).collect::<Vec<_>>();
            let said = if rows.is_empty() { "Nobody has downloaded your files in this space yet.".to_string() } else { table(&["FILE", "DOWNLOADED BY", "WHEN"], &cells) };
            Ok(Output::new(json!(rows), said))
        }
        Command::Download { space, folder, paths, dir, to } => {
            let dest = to.as_deref().map(absolute).transpose()?;
            let place = Place::find(ctx, &space, &folder)?;
            let answer = if paths.is_empty() {
                let dirs = if dir.is_empty() { vec![String::new()] } else { dir.iter().map(|d| d.trim_matches('/').to_string()).collect() };
                let marks: serde_json::Map<String, Value> = dirs.into_iter().map(|d| (d, json!({ "on": true, "needles": [] }))).collect();
                let rule = json!({ "dirs": marks, "files": {}, "runs": [] }).to_string();
                ctx.call(&ops::SHARE_READ_SELECTION, with(place.with_owner(), json!({ "rule": rule, "destDir": dest, "accept": true })))?
            } else {
                ctx.call(&ops::SHARE_READ_FILES, with(place.with_owner(), json!({ "relPaths": paths, "destDir": dest })))?
            };
            Ok(batch(&answer))
        }
        Command::Folder(command) => folder(ctx, command),
        Command::File(command) => file(ctx, command),
        Command::Mirror(command) => mirror(ctx, command),
    }
}

fn folder(ctx: &mut Ctx, command: FolderCommand) -> Result<Output, Failure> {
    match command {
        FolderCommand::Add { space, path, name, ignore, preview } => {
            let path = absolute(&path)?;
            let space = find_space(ctx, &space)?;
            let ignore = if ignore.is_empty() { Value::Null } else { json!(ignore) };
            if preview {
                let checked = ctx.call(&ops::OWNED_FOLDER_VALIDATE, json!({ "mountPath": path }))?;
                let scanned = ctx.call(&ops::OWNED_FOLDER_PREVIEW, json!({ "spaceId": space["spaceId"], "mountPath": path, "ignore": ignore }))?;
                return Ok(preview_result(&scanned, advisories(&checked)));
            }
            let name = name.unwrap_or_else(|| std::path::Path::new(&path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
            let answer = ctx.call(&ops::SHARE_CREATE_AND_MOUNT, json!({ "spaceId": space["spaceId"], "mountPath": path, "name": name, "ignore": ignore }))?;
            let place = Place { space, share: answer["share"].clone() };
            Ok(mount_result(&place, &answer, "Sharing"))
        }
        FolderCommand::Remove { space, folder, yes } => {
            let place = Place::find(ctx, &space, &folder)?;
            let me = ctx.call(&ops::PROFILE_GET, json!({}))?;
            if place.share["owner"] != me["personKey"] {
                return Err(Failure::failed(format!("\"{}\" is shared by someone else, and only they can stop sharing it. To stop mirroring it: mirall share mirror remove", place.name())));
            }
            ctx.confirm(&format!("Stop sharing \"{}\"? The folder on this computer stays as it is.", place.name()), yes, "--yes")?;
            ctx.call(&ops::OWNED_FOLDER_DELETE, place.ids())?;
            Ok(Output::new(json!({ "id": place.share["id"], "name": place.name(), "removed": true }), format!("Stopped sharing \"{}\".", place.name())))
        }
        FolderCommand::Rename { space, folder, name } => {
            let place = Place::find(ctx, &space, &folder)?;
            let share = ctx.call(&ops::SHARE_RENAME, with(place.ids(), json!({ "name": name })))?;
            Ok(Output::new(json!({ "id": share["id"], "name": shown_name(&share) }), format!("Renamed to \"{}\".", shown_name(&share))))
        }
        FolderCommand::Moved { space, folder, path } => {
            let path = absolute(&path)?;
            let place = Place::find(ctx, &space, &folder)?;
            let answer = ctx.call(&ops::OWNED_FOLDER_RELOCATE, with(place.ids(), json!({ "mountPath": path })))?;
            Ok(mount_result(&place, &answer, "Sharing"))
        }
        FolderCommand::Attach { space, folder, path, ignore } => {
            let path = absolute(&path)?;
            let place = Place::find(ctx, &space, &folder)?;
            let ignore = if ignore.is_empty() { Value::Null } else { json!(ignore) };
            let answer = ctx.call(&ops::OWNED_FOLDER_MOUNT, with(place.ids(), json!({ "mountPath": path, "ignore": ignore })))?;
            Ok(mount_result(&place, &answer, "Sharing"))
        }
        FolderCommand::Indexing { space, folder } => {
            let place = Place::find(ctx, &space, &folder)?;
            let status = ctx.call(&ops::OWNED_FOLDER_INDEX_STATUS, place.ids())?;
            let n = |field: &str| status[field].as_u64().unwrap_or(0);
            let result = json!({ "queued": n("queued"), "running": n("running"), "done": n("done"), "failed": n("failed"), "stalled": n("stalled"), "bytesQueued": n("bytesQueued"), "filesOnDisk": status["totalOnDisk"], "missing": n("missing") });
            let mut said = format!("{} done, {} being read, {} waiting ({}), {} failed.", n("done"), n("running"), n("queued"), bytes(n("bytesQueued")), n("failed"));
            if n("missing") > 0 {
                said.push_str(&format!(" {} not back in the folder since the restore.", n("missing")));
            }
            Ok(Output::new(result, said))
        }
        FolderCommand::Pause { space, folder } => {
            let place = Place::find(ctx, &space, &folder)?;
            ctx.call(&ops::OWNED_FOLDER_PAUSE_INDEX, place.ids())?;
            Ok(Output::new(json!({ "id": place.share["id"], "name": place.name(), "paused": true }), format!("Paused reading \"{}\".", place.name())))
        }
        FolderCommand::Resume { space, folder } => {
            let place = Place::find(ctx, &space, &folder)?;
            ctx.call(&ops::OWNED_FOLDER_RESUME_INDEX, place.ids())?;
            Ok(Output::new(json!({ "id": place.share["id"], "name": place.name(), "paused": false }), format!("Reading \"{}\" again.", place.name())))
        }
        FolderCommand::RemoveMissing { space, folder, yes } => {
            let place = Place::find(ctx, &space, &folder)?;
            ctx.confirm(&format!("Stop sharing every file that is not in \"{}\" right now? Mirrors remove their copies.", place.name()), yes, "--yes")?;
            ctx.call(&ops::OWNED_FOLDER_WITHDRAW_MISSING, place.ids())?;
            Ok(Output::new(json!({ "id": place.share["id"], "name": place.name(), "missingRemoved": true }), format!("Only what is in \"{}\" is shared from now on.", place.name())))
        }
    }
}

// A single file is listed under its name with a leading slash; either spelling names it.
fn named<'a>(files: &'a Value, name: &str) -> Vec<&'a Value> {
    let bare = name.trim_start_matches('/');
    list(&files["entries"]).iter().filter(|file| file["path"].as_str().is_some_and(|path| path.trim_start_matches('/') == bare)).collect()
}

fn not_shared(name: &str) -> Failure {
    Failure::failed(format!("No single file named \"{name}\" is shared in this space."))
}

fn single<'a>(files: &'a Value, name: &str) -> Result<&'a Value, Failure> {
    named(files, name).first().copied().ok_or_else(|| not_shared(name))
}

// Several members can share a file of the same name. The user's own is never the one to download,
// and between two others only the user can say whose.
fn to_download<'a>(ctx: &mut Ctx, files: &'a Value, name: &str, from: Option<&str>) -> Result<&'a Value, Failure> {
    let mut found = named(files, name);
    if found.is_empty() {
        return Err(not_shared(name));
    }
    if let Some(member) = from {
        found.retain(|file| is_member(&file["owner"], member));
        if found.is_empty() {
            return Err(Failure::failed(format!("\"{member}\" shares no single file named \"{name}\" in this space.")));
        }
    }
    if found.len() > 1 {
        let me = ctx.call(&ops::PROFILE_GET, json!({}))?;
        found.retain(|file| file["owner"]["publicKey"] != me["personKey"]);
    }
    match found.as_slice() {
        [one] => Ok(one),
        [] => Err(not_shared(name)),
        several => {
            let owners: Vec<String> = several.iter().map(|file| format!("{} ({})", text(&file["owner"]["displayName"]), text(&file["owner"]["publicKey"]))).collect();
            Err(Failure::usage(format!("More than one member shares \"{name}\". Say whose with --from: {}", owners.join(", "))))
        }
    }
}

fn is_member(owner: &Value, wanted: &str) -> bool {
    owner["publicKey"] == wanted || owner["displayName"].as_str().is_some_and(|name| name.to_lowercase() == wanted.to_lowercase())
}

fn file_on_disk(full: &str) -> Result<std::fs::Metadata, Failure> {
    let meta = std::fs::metadata(full).map_err(|err| Failure::failed(format!("{full}: {err}")))?;
    if meta.is_file() { Ok(meta) } else { Err(Failure::usage(format!("{full} is not a file. Share a folder with: mirall share folder add"))) }
}

fn file(ctx: &mut Ctx, command: FileCommand) -> Result<Output, Failure> {
    match command {
        FileCommand::Add { space, paths } => {
            let mut files = Vec::new();
            for path in &paths {
                let full = absolute(path)?;
                let meta = file_on_disk(&full)?;
                let name = std::path::Path::new(&full).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                files.push((full, name, meta.len()));
            }
            let space = find_space(ctx, &space)?;
            for (full, name, size) in &files {
                ctx.call(&ops::FILES_ADD, json!({ "spaceId": space["spaceId"], "filePath": full, "fileName": name, "fileSize": size }))?;
            }
            let names: Vec<&String> = files.iter().map(|(_, name, _)| name).collect();
            Ok(Output::new(json!({ "added": names }), format!("Sharing {} in \"{}\".", names.iter().map(|n| n.as_str()).collect::<Vec<_>>().join(", "), text(&space["name"]))))
        }
        FileCommand::Remove { space, name } => {
            let space = find_space(ctx, &space)?;
            let files = ctx.call(&ops::FILES_LIST, json!({ "spaceId": space["spaceId"] }))?;
            let me = ctx.call(&ops::PROFILE_GET, json!({}))?;
            // Two people can share a file of the same name; the one this removes is the user's own.
            let own: Vec<Value> = list(&files["entries"]).iter().filter(|file| file["owner"]["publicKey"] == me["personKey"]).cloned().collect();
            let path = match (single(&json!({ "entries": own }), &name), single(&files, &name)?) {
                (Ok(file), _) => file["path"].clone(),
                (Err(_), theirs) => return Err(Failure::failed(format!("{} is shared by {}, and only they can stop sharing it.", text(&theirs["path"]), theirs["owner"]["displayName"].as_str().unwrap_or("someone else")))),
            };
            ctx.call(&ops::FILES_REMOVE, json!({ "spaceId": space["spaceId"], "path": path }))?;
            Ok(Output::new(json!({ "path": path, "removed": true }), format!("Stopped sharing {}.", text(&path))))
        }
        FileCommand::Moved { space, name, path } => {
            let path = absolute(&path)?;
            file_on_disk(&path)?;
            let space = find_space(ctx, &space)?;
            let files = ctx.call(&ops::FILES_LIST, json!({ "spaceId": space["spaceId"] }))?;
            let listed = single(&files, &name)?["path"].clone();
            ctx.call(&ops::FILES_RELOCATE, json!({ "spaceId": space["spaceId"], "path": listed, "sourcePath": path }))?;
            Ok(Output::new(json!({ "path": listed, "source": path }), format!("{} is shared from {path} now.", text(&listed))))
        }
        FileCommand::Download { space, names, from, to } => {
            let dest = to.as_deref().map(absolute).transpose()?;
            let space = find_space(ctx, &space)?;
            let files = ctx.call(&ops::FILES_LIST, json!({ "spaceId": space["spaceId"] }))?;
            let mut by_owner: Vec<(Value, Vec<String>)> = Vec::new();
            for name in &names {
                let entry = to_download(ctx, &files, name, from.as_deref())?;
                let owner = entry["owner"]["publicKey"].clone();
                let path = text(&entry["path"]);
                match by_owner.iter_mut().find(|(key, _)| *key == owner) {
                    Some((_, paths)) => paths.push(path),
                    None => by_owner.push((owner, vec![path])),
                }
            }
            let mut total = json!({ "started": 0, "alreadyHere": 0, "waitingOnOwner": 0, "removed": 0, "failed": 0 });
            for (owner, paths) in by_owner {
                let answer = ctx.call(&ops::FILES_DOWNLOAD_MANY, json!({ "spaceId": space["spaceId"], "ownerKey": owner, "paths": paths, "destDir": dest }))?;
                for field in ["started", "alreadyHere", "waitingOnOwner", "removed", "failed"] {
                    total[field] = json!(total[field].as_u64().unwrap_or(0) + answer[field].as_u64().unwrap_or(0));
                }
                if answer["cancelled"] == true {
                    total["cancelled"] = json!(true);
                }
            }
            Ok(batch(&total))
        }
    }
}

fn mirror(ctx: &mut Ctx, command: MirrorCommand) -> Result<Output, Failure> {
    match command {
        MirrorCommand::Add { space, folder, path, preview } => {
            let path = absolute(&path)?;
            let place = Place::find(ctx, &space, &folder)?;
            if preview {
                let checked = ctx.call(&ops::FOREIGN_FOLDER_VALIDATE, json!({ "mountPath": path, "shareId": place.share["id"] }))?;
                let scanned = ctx.call(&ops::FOREIGN_FOLDER_PREVIEW, with(place.with_owner(), json!({ "mountPath": path })))?;
                return Ok(preview_result(&scanned, advisories(&checked)));
            }
            let answer = ctx.call(&ops::FOREIGN_FOLDER_MOUNT, with(place.with_owner(), json!({ "mountPath": path })))?;
            Ok(mount_result(&place, &answer, "Mirroring"))
        }
        MirrorCommand::Remove { space, folder } => {
            let place = Place::find(ctx, &space, &folder)?;
            ctx.call(&ops::FOREIGN_FOLDER_UNMOUNT, place.ids())?;
            Ok(Output::new(json!({ "id": place.share["id"], "name": place.name(), "mirrored": false }), format!("Stopped mirroring \"{}\". What was downloaded stays.", place.name())))
        }
        command @ (MirrorCommand::Pause { .. } | MirrorCommand::Resume { .. }) => {
            let enabled = matches!(command, MirrorCommand::Resume { .. });
            let (MirrorCommand::Pause { space, folder } | MirrorCommand::Resume { space, folder }) = command else { unreachable!("matched above") };
            let place = Place::find(ctx, &space, &folder)?;
            let mount = ctx.call(&ops::FOREIGN_FOLDER_SET_ENABLED, with(place.ids(), json!({ "enabled": enabled })))?;
            let said = if enabled { format!("Mirroring \"{}\" again.", place.name()) } else { format!("Paused mirroring \"{}\".", place.name()) };
            Ok(Output::new(json!({ "id": place.share["id"], "name": place.name(), "paused": mount["enabled"] == false, "status": mount["status"] }), said))
        }
        MirrorCommand::Retry { space, folder } => {
            let place = Place::find(ctx, &space, &folder)?;
            ctx.call(&ops::FOREIGN_FOLDER_RETRY, place.ids())?;
            Ok(Output::new(json!({ "id": place.share["id"], "name": place.name(), "retrying": true }), format!("Trying \"{}\" again.", place.name())))
        }
        MirrorCommand::Move { space, folder, path, preview } => {
            let path = absolute(&path)?;
            let place = Place::find(ctx, &space, &folder)?;
            if preview {
                let checked = ctx.call(&ops::FOREIGN_FOLDER_VALIDATE, json!({ "mountPath": path, "shareId": place.share["id"] }))?;
                return Ok(Output::new(json!({ "preview": true, "path": checked["mountPath"], "advisories": advisories(&checked) }), format!("{} can be used. Nothing was changed.{}", text(&checked["mountPath"]), advisory_lines(&advisories(&checked)))));
            }
            let answer = ctx.call(&ops::FOREIGN_FOLDER_RELOCATE, with(place.ids(), json!({ "mountPath": path })))?;
            Ok(mount_result(&place, &answer, "Mirroring"))
        }
    }
}
