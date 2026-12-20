use super::text;
use crate::ctx::Ctx;
use crate::failure::Failure;
use crate::ops;
use crate::output::{lines, when_or, Output};
use serde_json::{json, Value};

#[derive(clap::Subcommand)]
pub enum Command {
    /// Your name and key, as the people you share with see them
    Show,
    /// Change your name
    SetName { name: String },
    /// Go on writing from this computer after the same identity ran on another one
    #[command(long_about = "Go on writing from this computer after the same identity was seen on another computer and this one stopped writing. Only once Mirall is quit or removed on the other computer: two computers writing as one identity split it for everyone you share with.")]
    KeepThisComputer {
        /// Do not ask to confirm
        #[arg(long)]
        yes: bool,
    },
}

fn shown(profile: &Value) -> Value {
    json!({ "name": profile["displayName"], "key": profile["personKey"], "hasPicture": !profile["avatar"].is_null() })
}

pub fn run(ctx: &mut Ctx, command: Command) -> Result<Output, Failure> {
    match command {
        Command::Show => {
            let greeting = ctx.open_greeting()?;
            let profile = ctx.call(&ops::PROFILE_GET, json!({}))?;
            if profile.is_null() {
                return Ok(Output::new(json!({ "name": null, "key": null, "hasPicture": false, "twin": greeting.identity["twin"] }), "No profile yet. Set a name with: mirall profile set-name"));
            }
            let mut result = shown(&profile);
            result["twin"] = greeting.identity["twin"].clone();
            let mut rows = vec![("Name", text(&profile["displayName"])), ("Key", text(&profile["personKey"]))];
            if !greeting.identity["twin"].is_null() {
                rows.push(("Writing", format!("stopped since {}: this identity also runs on another computer", when_or(&greeting.identity["twin"]["since"], "an unknown time"))));
            }
            Ok(Output::new(result, lines(&rows)))
        }
        Command::SetName { name } => {
            let current = ctx.call(&ops::PROFILE_GET, json!({}))?;
            let profile = ctx.call(&ops::PROFILE_SET, json!({ "displayName": name, "avatar": current["avatar"] }))?;
            Ok(Output::new(shown(&profile), format!("Your name is {} now.", text(&profile["displayName"]))))
        }
        Command::KeepThisComputer { yes } => {
            ctx.confirm("Go on writing from this computer? Only when Mirall is quit or removed on the other computer.", yes, "--yes")?;
            ctx.call(&ops::IDENTITY_TWIN_RESUME, json!({}))?;
            Ok(Output::new(json!({ "writing": true }), "This computer writes again."))
        }
    }
}
