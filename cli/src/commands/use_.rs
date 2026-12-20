use crate::failure::Failure;
use crate::output::Output;
use crate::target;
use serde_json::json;

#[derive(clap::Args)]
pub struct Args {
    /// "local" or this computer's name; without it, shows the current choice
    pub name: Option<String>,
}

pub fn run(args: Args, on: Option<&str>) -> Result<Output, Failure> {
    let host = target::host_name();
    if let Some(name) = args.name {
        if !target::is_this_computer(&name, &host) {
            return Err(target::refuse_other(&name));
        }
        target::choose(&name)?;
        return Ok(Output::new(json!({ "target": name, "thisComputer": true }), format!("Commands now talk to {name} (this computer).")));
    }
    let name = target::named(on).unwrap_or_else(|| target::LOCAL.to_string());
    if !target::is_this_computer(&name, &host) {
        return Err(target::refuse_other(&name));
    }
    Ok(Output::new(json!({ "target": name, "thisComputer": true }), format!("{name} (this computer)")))
}
