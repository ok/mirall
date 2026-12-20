use super::follow;
use crate::ctx::Ctx;
use crate::failure::Failure;
use crate::ops;
use crate::output::{lines, when_or, Output};
use crate::service;
use crate::session::VERSION;
use serde_json::{json, Value};

#[derive(clap::Args)]
pub struct Args {
    /// Stay connected and print the status again whenever it changes
    #[arg(long)]
    pub follow: bool,
}

pub fn run(ctx: &mut Ctx, args: Args) -> Result<Output, Failure> {
    if args.follow { follow(ctx, snapshot) } else { snapshot(ctx) }
}

fn service_status(ctx: &mut Ctx) -> Value {
    let definition = service::read(&ctx.data_dir);
    let state = service::state_of(definition.as_ref());
    let (running, held) = match (&definition, state) {
        (Some(definition), service::State::On) => (service::running(definition, ctx.runner.as_mut()), service::held(definition, ctx.runner.as_mut())),
        _ => (false, false),
    };
    let state = match state {
        service::State::Unavailable => "unavailable",
        service::State::Off => "off",
        service::State::On => "on",
    };
    json!({ "state": state, "running": running, "heldOff": held })
}

fn service_text(status: &Value) -> String {
    match (status["state"].as_str().unwrap_or_default(), status["running"] == true, status["heldOff"] == true) {
        ("on", _, true) => "on, held off until mirall service start or until Mirall is opened".into(),
        ("on", true, _) => "on, running".into(),
        ("on", false, _) => "on, not running".into(),
        ("off", _, _) => "off".into(),
        _ => "not set up on this computer".into(),
    }
}

fn twin_text(twin: &Value) -> String {
    let other = if twin["connected"] == true { "the other computer is connected" } else { "the other computer is not connected" };
    format!("stopped writing since {}: this identity also runs on another computer ({other}). See mirall profile keep-this-computer.", when_or(&twin["since"], "an unknown time"))
}

fn snapshot(ctx: &mut Ctx) -> Result<Output, Failure> {
    let greeting = ctx.open_greeting()?;
    let service = service_status(ctx);
    let mut result = json!({
        "version": greeting.app_version,
        "commandVersion": VERSION,
        "channel": greeting.channel,
        "socket": greeting.socket,
        "dataDir": ctx.data_dir.display().to_string(),
        "twin": greeting.identity["twin"],
        "restore": greeting.identity["restore"],
        "service": service,
    });
    let mut text = vec![
        ("Mirall", format!("{} ({}), command {}", greeting.app_version, greeting.channel, VERSION)),
        ("Data", ctx.data_dir.display().to_string()),
        ("Service", service_text(&result["service"])),
    ];

    let organization = ctx.call(&ops::MANAGED_GET, json!({}))?;
    let network = ctx.call(&ops::NETWORK_STATUS_GET, json!({}))?;
    let spaces = ctx.call(&ops::SPACES_LIST, json!({}))?;
    let transfers = ctx.call(&ops::TRANSFERS_LIST, json!({}))?;
    let backup = ctx.call(&ops::BACKUP_STATUS, json!({}))?;

    let count = |field: &str| transfers.as_array().map_or(0, |list| list.iter().map(|space| space[field].as_array().map_or(0, Vec::len)).sum::<usize>());
    result["organization"] = if organization.is_null() { Value::Null } else { json!({ "name": organization["organization"]["name"], "revoked": organization["revoked"] }) };
    result["network"] = json!({ "state": network["state"], "peers": network["peerCount"], "reachability": network["canary"]["state"] });
    result["spaces"] = json!(spaces.as_array().map_or(0, Vec::len));
    result["transfers"] = json!({ "downloads": count("downloads"), "serving": count("serving") });
    result["backup"] = json!({ "state": backup["state"], "verdict": backup["verdict"], "lastSuccessAt": backup["lastSuccessAt"] });

    text.push(("Identity", if greeting.identity["twin"].is_null() { "open".to_string() } else { twin_text(&greeting.identity["twin"]) }));
    if !organization.is_null() {
        text.push(("Organization", organization["organization"]["name"].as_str().unwrap_or_default().to_string()));
    }
    text.push(("Network", format!("{}, {} peers", network["state"].as_str().unwrap_or("unknown"), network["peerCount"].as_u64().unwrap_or(0))));
    text.push(("Spaces", result["spaces"].to_string()));
    text.push(("Transfers", format!("{} downloading, {} being sent", result["transfers"]["downloads"], result["transfers"]["serving"])));
    text.push(("Backup", match backup["state"].as_str().unwrap_or("off") {
        "off" => "off".to_string(),
        state => format!("{state}, last backup {}", when_or(&backup["lastSuccessAt"], "never")),
    }));
    Ok(Output::new(result, lines(&text)))
}
