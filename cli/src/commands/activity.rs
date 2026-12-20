use super::{absolute, find_space, list, text};
use crate::ctx::Ctx;
use crate::failure::Failure;
use crate::ops;
use crate::output::{lines, table, when, when_or, Output};
use serde_json::{json, Value};

#[derive(clap::Subcommand)]
pub enum Command {
    /// The activity log, newest first
    List {
        #[arg(long)]
        space: Option<String>,
        /// members, files, folders, security or network (may be given more than once)
        #[arg(long, value_parser = ["members", "files", "folders", "security", "network"])]
        category: Vec<String>,
        /// Only entries that contain this text
        #[arg(long)]
        search: Option<String>,
        /// Only entries from this day on (YYYY-MM-DD, UTC)
        #[arg(long, value_name = "DATE")]
        since: Option<String>,
        /// Only entries before this day (YYYY-MM-DD, UTC)
        #[arg(long, value_name = "DATE")]
        until: Option<String>,
        #[arg(long, default_value_t = 50)]
        limit: u64,
        /// Go on from where an earlier page ended
        #[arg(long)]
        cursor: Option<u64>,
    },
    /// The whole log as JSON
    Export {
        #[arg(long)]
        space: Option<String>,
        #[arg(long, value_name = "DATE")]
        since: Option<String>,
        #[arg(long, value_name = "DATE")]
        until: Option<String>,
        /// Write the export to this file instead of printing it
        #[arg(long, value_name = "FILE")]
        output: Option<String>,
    },
    /// How many entries the log holds, and from when
    Stats,
    /// The spaces the log has entries for
    Spaces,
    /// The people the log has entries for
    People,
    /// Show how the log is kept, or change it
    Config {
        #[arg(long, value_parser = ["on", "off"])]
        logging: Option<String>,
        #[arg(long, value_name = "DAYS")]
        retention_days: Option<u64>,
        #[arg(long, value_name = "COUNT")]
        max_entries: Option<u64>,
    },
    /// Delete every entry of the log
    Purge {
        /// Do not ask to confirm
        #[arg(long)]
        yes: bool,
    },
    /// Check a file on disk against the log: was this exact content shared or received
    CheckFile { path: String },
}

// A day as the first millisecond of it, UTC.
pub fn day(date: &str) -> Result<u64, Failure> {
    let bad = || Failure::usage(format!("\"{date}\" is not a date. Write it as YYYY-MM-DD."));
    let parts: Vec<&str> = date.split('-').collect();
    let [y, m, d] = parts.as_slice() else { return Err(bad()) };
    let (y, m, d): (i64, i64, i64) = (y.parse().map_err(|_| bad())?, m.parse().map_err(|_| bad())?, d.parse().map_err(|_| bad())?);
    if !(1970..=9999).contains(&y) || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return Err(bad());
    }
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Ok(((era * 146_097 + doe - 719_468) * 86_400_000) as u64)
}

fn space_id(ctx: &mut Ctx, space: Option<&str>) -> Result<Value, Failure> {
    Ok(match space {
        Some(space) => find_space(ctx, space)?["spaceId"].clone(),
        None => Value::Null,
    })
}

fn entry(e: &Value) -> Value {
    json!({
        "seq": e["seq"],
        "at": e["ts"],
        "kind": e["kind"],
        "category": e["category"],
        "outcome": e["outcome"],
        "code": e["code"],
        "actor": e["actor"]["name"],
        "actorKey": e["actor"]["key"],
        "space": e["space"]["name"],
        "spaceId": e["space"]["id"],
        "target": e["target"]["name"],
    })
}

fn config_output(config: &Value) -> Output {
    let result = json!({ "logging": config["enabled"], "retentionDays": config["retentionDays"], "maxEntries": config["maxEntries"], "deletionLocked": config["deleteLocked"] });
    let said = lines(&[
        ("Logging", if config["enabled"] == true { "on" } else { "off" }.to_string()),
        ("Kept for", format!("{} days", config["retentionDays"])),
        ("At most", format!("{} entries", config["maxEntries"])),
    ]);
    Output::new(result, said)
}

pub fn run(ctx: &mut Ctx, command: Command) -> Result<Output, Failure> {
    match command {
        Command::List { space, category, search, since, until, limit, cursor } => {
            let since = since.as_deref().map(day).transpose()?;
            let until = until.as_deref().map(day).transpose()?;
            let space = space_id(ctx, space.as_deref())?;
            let categories = if category.is_empty() { Value::Null } else { json!(category) };
            let page = ctx.call(&ops::AUDIT_LIST, json!({ "spaceId": space, "categories": categories, "search": search, "since": since, "until": until, "limit": limit, "cursor": cursor }))?;
            let rows: Vec<Value> = list(&page["entries"]).iter().map(entry).collect();
            let cells = rows.iter().map(|row| vec![when_or(&row["at"], ""), text(&row["kind"]), text(&row["actor"]), text(&row["space"]), text(&row["target"]), text(&row["outcome"])]).collect::<Vec<_>>();
            let mut said = if rows.is_empty() { "No entries.".to_string() } else { table(&["WHEN", "WHAT", "WHO", "SPACE", "ON", "OUTCOME"], &cells) };
            if let Some(next) = page["nextCursor"].as_u64() {
                said.push_str(&format!("\nMore with: --cursor {next}"));
            }
            Ok(Output::new(json!({ "entries": rows, "nextCursor": page["nextCursor"] }), said))
        }
        Command::Export { space, since, until, output } => {
            let since = since.as_deref().map(day).transpose()?;
            let until = until.as_deref().map(day).transpose()?;
            let space = space_id(ctx, space.as_deref())?;
            let export = ctx.call(&ops::AUDIT_EXPORT, json!({ "spaceId": space, "since": since, "until": until }))?;
            let pretty = serde_json::to_string_pretty(&export).map_err(|err| Failure::failed(err.to_string()))?;
            let count = list(&export["entries"]).len();
            match output {
                Some(file) => {
                    std::fs::write(&file, pretty).map_err(|err| Failure::failed(format!("Could not write {file}: {err}")))?;
                    Ok(Output::new(json!({ "file": file, "entries": count }), format!("Wrote {count} entries to {file}.")))
                }
                None => Ok(Output::new(json!({ "entries": count, "export": export }), pretty)),
            }
        }
        Command::Stats => {
            let stats = ctx.call(&ops::AUDIT_STATS, json!({}))?;
            let result = json!({ "entries": stats["count"], "oldestAt": stats["oldestTs"], "newestAt": stats["newestTs"] });
            let said = match stats["oldestTs"].as_u64() {
                Some(oldest) => format!("{} entries, from {} to {}.", stats["count"], when(oldest), when_or(&stats["newestTs"], "now")),
                None => "The log is empty.".to_string(),
            };
            Ok(Output::new(result, said))
        }
        Command::Spaces => {
            let spaces = ctx.call(&ops::AUDIT_SPACES, json!({}))?;
            let rows: Vec<Value> = list(&spaces).iter().map(|s| json!({ "id": s["id"], "name": s["name"] })).collect();
            let cells = rows.iter().map(|row| vec![text(&row["name"]), text(&row["id"])]).collect::<Vec<_>>();
            Ok(Output::new(json!(rows), if cells.is_empty() { "No entries.".to_string() } else { table(&["SPACE", "ID"], &cells) }))
        }
        Command::People => {
            let actors = ctx.call(&ops::AUDIT_ACTORS, json!({}))?;
            let rows: Vec<Value> = list(&actors).iter().map(|a| json!({ "key": a["key"], "name": a["name"] })).collect();
            let cells = rows.iter().map(|row| vec![text(&row["name"]), text(&row["key"])]).collect::<Vec<_>>();
            Ok(Output::new(json!(rows), if cells.is_empty() { "No entries.".to_string() } else { table(&["NAME", "KEY"], &cells) }))
        }
        Command::Config { logging: None, retention_days: None, max_entries: None } => Ok(config_output(&ctx.call(&ops::AUDIT_GET_CONFIG, json!({}))?)),
        Command::Config { logging, retention_days, max_entries } => {
            let enabled = logging.map(|state| state == "on");
            Ok(config_output(&ctx.call(&ops::AUDIT_CONFIGURE, json!({ "enabled": enabled, "retentionDays": retention_days, "maxEntries": max_entries }))?))
        }
        Command::Purge { yes } => {
            ctx.confirm("Delete every entry of the activity log? This cannot be undone.", yes, "--yes")?;
            let answer = ctx.call(&ops::AUDIT_PURGE, json!({}))?;
            Ok(Output::new(json!({ "purged": answer["purged"] }), format!("Deleted {} entries.", answer["purged"])))
        }
        Command::CheckFile { path } => {
            let path = absolute(&path)?;
            ctx.term.working("Reading the file. A large one takes a while.");
            let checked = ctx.call(&ops::AUDIT_CHECK_FILE, json!({ "checkId": "cli", "filePath": path }))?;
            let matches: Vec<Value> = list(&checked["matches"]).iter().map(entry).collect();
            let result = json!({ "verdict": checked["verdict"], "sha256": checked["sha256"], "size": checked["size"], "matches": matches });
            let said = format!("{}: {} ({} entries in the log name this content).", path, text(&checked["verdict"]), matches.len());
            Ok(Output::new(result, said))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::day;

    #[test]
    fn a_day_is_its_first_millisecond() {
        assert_eq!(day("1970-01-01").unwrap(), 0);
        assert_eq!(day("2026-12-17").unwrap(), 1_797_465_600_000);
        assert_eq!(day("2024-02-29").unwrap(), 1_709_164_800_000);
        assert!(day("17.12.2026").is_err());
        assert!(day("2026-13-01").is_err());
    }
}
