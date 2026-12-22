use super::{find_member, find_space, list, pick, text};
use crate::ctx::Ctx;
use crate::failure::Failure;
use crate::ops;
use crate::output::{table, Output};
use serde_json::{json, Value};

#[derive(clap::Subcommand)]
pub enum Command {
    /// The members of a space, with their role and whether they are connected
    List { space: String },
    /// People who asked to join and wait for an owner's answer
    Pending { space: String },
    /// Create an invite code for a space
    #[command(long_about = "Create an invite code for a space. Whoever redeems it asks to join, and an owner approves the request. With --auto-admit the code admits whoever holds it, without anyone approving, until it expires.")]
    Invite {
        space: String,
        /// Admit whoever holds the code without an owner's approval
        #[arg(long, requires = "expires_hours")]
        auto_admit: bool,
        /// How long the code is valid
        #[arg(long, value_name = "HOURS")]
        expires_hours: Option<u64>,
    },
    /// Approve a request to join
    Approve { space: String, who: String },
    /// Turn a request to join down
    Deny { space: String, who: String },
    /// Remove a member from a space
    Remove {
        space: String,
        who: String,
        /// Do not ask to confirm
        #[arg(long)]
        yes: bool,
    },
    /// Make a member an owner, or an owner a member
    Role {
        space: String,
        who: String,
        #[arg(value_parser = ["owner", "member"])]
        role: String,
    },
}

fn waiting(ctx: &mut Ctx, space_id: &Value, who: &str) -> Result<Value, Failure> {
    let pending = ctx.call(&ops::SPACE_PENDING_REQUESTS, json!({ "spaceId": space_id }))?;
    pick("request to join from", who, list(&pending), "publicKey", &["displayName"])
}

pub fn run(ctx: &mut Ctx, command: Command) -> Result<Output, Failure> {
    match command {
        Command::List { space } => {
            let space = find_space(ctx, &space)?;
            let args = json!({ "spaceId": space["spaceId"] });
            let members = ctx.call(&ops::SPACE_MEMBERS, args.clone())?;
            let roles = ctx.call(&ops::SPACE_MEMBER_ROLES, args.clone())?;
            let online = ctx.call(&ops::MEMBERS_ONLINE, args.clone())?;
            let reach = ctx.call(&ops::MEMBERS_REACH, args)?;
            let rows: Vec<Value> = list(&members)
                .iter()
                .map(|member| {
                    let key = &member["publicKey"];
                    let role = list(&roles["members"]).iter().find(|row| &row["publicKey"] == key).map_or(Value::Null, |row| row["role"].clone());
                    json!({
                        "key": key,
                        "name": member["displayName"],
                        "status": member["status"].as_str().unwrap_or("approved"),
                        "role": role,
                        "online": list(&online).contains(key),
                        "reach": reach["members"][key.as_str().unwrap_or_default()],
                    })
                })
                .collect();
            let cells = rows
                .iter()
                .map(|row| {
                    let connected = match (row["online"] == true, row["reach"].as_str()) {
                        (true, Some(reach)) => format!("connected ({reach})"),
                        (true, None) => "connected".to_string(),
                        (false, _) => "away".to_string(),
                    };
                    vec![text(&row["name"]), text(&row["role"]), text(&row["status"]), connected, text(&row["key"])]
                })
                .collect::<Vec<_>>();
            Ok(Output::new(json!(rows), table(&["NAME", "ROLE", "STATUS", "CONNECTION", "KEY"], &cells)))
        }
        Command::Pending { space } => {
            let space = find_space(ctx, &space)?;
            let pending = ctx.call(&ops::SPACE_PENDING_REQUESTS, json!({ "spaceId": space["spaceId"] }))?;
            let rows: Vec<Value> = list(&pending).iter().map(|request| json!({ "key": request["publicKey"], "name": request["displayName"] })).collect();
            let cells = rows.iter().map(|row| vec![text(&row["name"]), text(&row["key"])]).collect::<Vec<_>>();
            let said = if rows.is_empty() { "Nobody is waiting.".to_string() } else { table(&["NAME", "KEY"], &cells) };
            Ok(Output::new(json!(rows), said))
        }
        Command::Invite { space, auto_admit, expires_hours } => {
            let space = find_space(ctx, &space)?;
            let expires = expires_hours.map(|hours| hours.saturating_mul(3_600_000));
            let code = ctx.call(&ops::SPACE_INVITE, json!({ "spaceId": space["spaceId"], "autoAdmit": auto_admit, "expiresInMs": expires }))?;
            Ok(Output::new(json!({ "code": code, "space": space["spaceId"], "autoAdmit": auto_admit, "expiresHours": expires_hours }), text(&code)))
        }
        Command::Approve { space, who } => {
            let space = find_space(ctx, &space)?;
            let request = waiting(ctx, &space["spaceId"], &who)?;
            let answer = ctx.call(&ops::SPACE_APPROVE_MEMBER, json!({ "spaceId": space["spaceId"], "publicKey": request["publicKey"] }))?;
            if answer["granted"] != true {
                return Err(Failure::failed(format!("{} is no longer waiting to join.", text(&request["displayName"]))));
            }
            let delivered = answer["delivered"] == true;
            let said = if delivered { format!("Approved {}.", text(&request["displayName"])) } else { format!("Approved {}. They learn of it when they next connect.", text(&request["displayName"])) };
            Ok(Output::new(json!({ "key": request["publicKey"], "name": request["displayName"], "approved": true, "delivered": delivered }), said))
        }
        Command::Deny { space, who } => {
            let space = find_space(ctx, &space)?;
            let request = waiting(ctx, &space["spaceId"], &who)?;
            let answer = ctx.call(&ops::SPACE_DENY_MEMBER, json!({ "spaceId": space["spaceId"], "publicKey": request["publicKey"] }))?;
            let name = text(&request["displayName"]);
            match answer["outcome"].as_str() {
                Some("denied") => Ok(Output::new(json!({ "key": request["publicKey"], "name": name, "outcome": "denied" }), format!("Turned {name} down."))),
                Some("already-approved") => Err(Failure::failed(format!("{name} was approved already and is a member. To take that back: mirall members remove"))),
                _ => Err(Failure::failed(format!("{name} is no longer waiting to join."))),
            }
        }
        Command::Remove { space, who, yes } => {
            let space = find_space(ctx, &space)?;
            let member = find_member(ctx, &text(&space["spaceId"]), &who)?;
            ctx.confirm(&format!("Remove {} from \"{}\"?", text(&member["displayName"]), text(&space["name"])), yes, "--yes")?;
            ctx.call(&ops::SPACE_REMOVE_MEMBER, json!({ "spaceId": space["spaceId"], "publicKey": member["publicKey"] }))?;
            Ok(Output::new(json!({ "key": member["publicKey"], "name": member["displayName"], "removed": true }), format!("Removed {}.", text(&member["displayName"]))))
        }
        Command::Role { space, who, role } => {
            let space = find_space(ctx, &space)?;
            let member = find_member(ctx, &text(&space["spaceId"]), &who)?;
            ctx.call(&ops::SPACE_SET_MEMBER_ROLE, json!({ "spaceId": space["spaceId"], "publicKey": member["publicKey"], "owner": role == "owner" }))?;
            Ok(Output::new(json!({ "key": member["publicKey"], "name": member["displayName"], "role": role }), format!("{} is {} now.", text(&member["displayName"]), if role == "owner" { "an owner" } else { "a member" })))
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::Cli;
    use clap::Parser;

    // Such a code cannot be withdrawn, so how long it lasts is said by whoever makes it.
    #[test]
    fn an_invite_that_admits_by_itself_needs_an_end() {
        assert!(Cli::try_parse_from(["mirall", "members", "invite", "Studio", "--auto-admit"]).is_err());
        assert!(Cli::try_parse_from(["mirall", "members", "invite", "Studio", "--auto-admit", "--expires-hours", "2"]).is_ok());
        assert!(Cli::try_parse_from(["mirall", "members", "invite", "Studio"]).is_ok());
    }
}
