use super::{list, text};
use crate::ctx::Ctx;
use crate::failure::Failure;
use crate::ops;
use crate::output::{lines, Output};
use serde_json::{json, Value};

#[derive(clap::Subcommand)]
pub enum Command {
    /// The organization that manages this Mirall, if one does
    Show,
    /// What an activation code would connect this Mirall to, without connecting
    Preview {
        code: Option<String>,
        /// Read the activation code from standard input
        #[arg(long, conflicts_with = "code")]
        code_stdin: bool,
    },
    /// Accept an organization's configuration
    Accept {
        code: Option<String>,
        #[arg(long, conflicts_with = "code")]
        code_stdin: bool,
        /// Do not ask to confirm
        #[arg(long)]
        yes: bool,
    },
    /// Leave the organization's configuration
    Leave {
        /// Do not ask to confirm
        #[arg(long)]
        yes: bool,
    },
}

fn code_from(ctx: &mut Ctx, code: Option<String>, stdin: bool) -> Result<String, Failure> {
    match code {
        Some(code) => Ok(code.trim().to_string()),
        None if stdin => ctx.term.stdin_line().map(|line| line.trim().to_string()).map_err(|err| Failure::failed(format!("Could not read the activation code: {err}"))),
        None => Err(Failure::usage("Give the activation code, or pass --code-stdin and send it on standard input.")),
    }
}

fn view(managed: &Value) -> Output {
    let result = json!({
        "name": managed["organization"]["name"],
        "supportUrl": managed["organization"]["supportUrl"],
        "supportEmail": managed["organization"]["supportEmail"],
        "locked": managed["locked"],
        "backupFolder": managed["backupFolder"],
        "revoked": managed["revoked"] == true,
    });
    let locked: Vec<String> = list(&managed["locked"]).iter().map(text).collect();
    let said = lines(&[
        ("Organization", text(&managed["organization"]["name"])),
        ("Sets", if locked.is_empty() { "nothing".to_string() } else { locked.join(", ") }),
        ("Support", managed["organization"]["supportEmail"].as_str().or(managed["organization"]["supportUrl"].as_str()).unwrap_or("none given").to_string()),
    ]);
    Output::new(result, said)
}

fn preview(ctx: &mut Ctx, code: &str) -> Result<Value, Failure> {
    let preview = ctx.call(&ops::MANAGED_PREVIEW, json!({ "code": code }))?;
    match preview["kind"].as_str() {
        Some("ready") => Ok(preview),
        Some("no-configuration") => Err(Failure::failed("This code is valid, but its organization has published no configuration yet.")),
        Some("unreachable") => Err(Failure::failed("The organization's configuration could not be reached. Check the connection and try again.")),
        _ => Err(Failure::failed("That is not a valid activation code.")),
    }
}

pub fn run(ctx: &mut Ctx, command: Command) -> Result<Output, Failure> {
    match command {
        Command::Show => {
            let managed = ctx.call(&ops::MANAGED_GET, json!({}))?;
            if managed.is_null() {
                return Ok(Output::new(Value::Null, "No organization manages this Mirall."));
            }
            Ok(view(&managed))
        }
        Command::Preview { code, code_stdin } => {
            let code = code_from(ctx, code, code_stdin)?;
            let preview = preview(ctx, &code)?;
            let name = text(&preview["organization"]["name"]);
            let said = match (preview["alreadyConnected"] == true, preview["replaces"].as_str()) {
                (true, _) => format!("This Mirall is already managed by {name}."),
                (false, Some(other)) => format!("This code connects this Mirall to {name}, in place of {other}."),
                (false, None) => format!("This code connects this Mirall to {name}."),
            };
            Ok(Output::new(json!({ "name": name, "alreadyConnected": preview["alreadyConnected"], "replaces": preview["replaces"] }), said))
        }
        Command::Accept { code, code_stdin, yes } => {
            let code = code_from(ctx, code, code_stdin)?;
            let preview = preview(ctx, &code)?;
            let name = text(&preview["organization"]["name"]);
            ctx.confirm(&format!("Let {name} manage settings of this Mirall?"), yes, "--yes")?;
            Ok(view(&ctx.call(&ops::MANAGED_ACCEPT, json!({ "code": code }))?))
        }
        Command::Leave { yes } => {
            ctx.confirm("Leave the organization's configuration? Its settings stop applying to this Mirall.", yes, "--yes")?;
            let answer = ctx.call(&ops::MANAGED_LEAVE, json!({}))?;
            let said = match answer["left"].as_str() {
                Some(name) => format!("Left {name}."),
                None => "No organization managed this Mirall.".to_string(),
            };
            Ok(Output::new(json!({ "left": answer["left"] }), said))
        }
    }
}
