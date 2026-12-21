// The login service, driven through the system's own service manager. Which program the service
// runs is the app's to work out: it leaves the definition this build would install as a file beside
// the data, and the command installs that text and works out no path.
use crate::failure::Failure;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

pub const DEFINITION_FILE: &str = "service-definition.json";
const DEFINITION_VERSION: u64 = 1;
const GONE_LOOKS: u32 = 350;
const LOOK: Duration = Duration::from_millis(100);

pub trait Runner {
    fn run(&mut self, program: &str, args: &[&str]) -> Option<String>;
    fn pause(&mut self, time: Duration);
}

pub struct SystemRunner;

impl Runner for SystemRunner {
    fn run(&mut self, program: &str, args: &[&str]) -> Option<String> {
        let output = Command::new(program).args(args).output().ok()?;
        output.status.success().then(|| String::from_utf8_lossy(&output.stdout).into_owned())
    }

    fn pause(&mut self, time: Duration) {
        std::thread::sleep(time);
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum System {
    Launchd,
    Systemd,
    TaskScheduler,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Definition {
    pub system: System,
    pub name: String,
    pub file: PathBuf,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum State {
    Unavailable,
    Off,
    On,
}

pub fn parse(text: &str) -> Option<Definition> {
    let raw: Value = serde_json::from_str(text).ok()?;
    if raw.get("v")?.as_u64()? != DEFINITION_VERSION {
        return None;
    }
    let (system, name) = match raw.get("system")?.as_str()? {
        "darwin" => (System::Launchd, raw.get("label")?),
        "linux" => (System::Systemd, raw.get("unit")?),
        "win32" => (System::TaskScheduler, raw.get("task")?),
        _ => return None,
    };
    let file = PathBuf::from(raw.get("file")?.as_str()?);
    let text = raw.get("text")?.as_str()?.to_string();
    let name = name.as_str()?.to_string();
    (file.is_absolute() && !name.is_empty() && !text.is_empty()).then_some(Definition { system, name, file, text })
}

const HERE: System = if cfg!(target_os = "macos") {
    System::Launchd
} else if cfg!(windows) {
    System::TaskScheduler
} else {
    System::Systemd
};

// A definition written for another system, as in a data folder copied between computers, is none.
pub fn read(data_dir: &Path) -> Option<Definition> {
    parse(&fs::read_to_string(data_dir.join(DEFINITION_FILE)).ok()?).filter(|definition| definition.system == HERE)
}

pub fn state_of(definition: Option<&Definition>) -> State {
    match definition {
        None => State::Unavailable,
        Some(definition) if definition.file.exists() => State::On,
        Some(_) => State::Off,
    }
}

pub fn hint(data_dir: &Path) -> String {
    match state_of(read(data_dir).as_ref()) {
        State::Unavailable => "Open Mirall.".to_string(),
        State::Off => "Open Mirall, or turn its service on with: mirall service on".to_string(),
        State::On => "Start its service with: mirall service start".to_string(),
    }
}

pub fn need(data_dir: &Path) -> Result<Definition, Failure> {
    read(data_dir).ok_or_else(|| Failure::failed("Mirall has not left its service definition on this computer yet. Open Mirall once, then try again."))
}

#[cfg(unix)]
fn uid() -> u32 {
    unsafe { libc::getuid() }
}

#[cfg(windows)]
fn uid() -> u32 {
    0
}

fn windows_tool(parts: &[&str]) -> String {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
    format!(r"{root}\System32\{}", parts.join(r"\"))
}

struct Tools {
    launchctl: &'static str,
    systemctl: &'static str,
    schtasks: String,
    powershell: String,
    domain: String,
}

fn tools() -> Tools {
    Tools {
        launchctl: "/bin/launchctl",
        systemctl: if Path::new("/usr/bin/systemctl").exists() { "/usr/bin/systemctl" } else { "/bin/systemctl" },
        schtasks: windows_tool(&["schtasks.exe"]),
        powershell: windows_tool(&["WindowsPowerShell", "v1.0", "powershell.exe"]),
        domain: format!("gui/{}", uid()),
    }
}

fn failed(step: &str) -> Failure {
    Failure::failed(format!("The system's service manager refused to {step}."))
}

fn write_definition(definition: &Definition) -> Result<(), Failure> {
    let bytes = if definition.system == System::TaskScheduler {
        let mut out = vec![0xff, 0xfe];
        out.extend(definition.text.encode_utf16().flat_map(u16::to_le_bytes));
        out
    } else {
        definition.text.clone().into_bytes()
    };
    let written = definition.file.parent().map_or(Ok(()), fs::create_dir_all).and_then(|()| fs::write(&definition.file, bytes));
    written.map_err(|err| Failure::failed(format!("Could not write {}: {err}", definition.file.display())))
}

fn launchd_gone(definition: &Definition, runner: &mut dyn Runner) {
    let tools = tools();
    let service = format!("{}/{}", tools.domain, definition.name);
    runner.run(tools.launchctl, &["bootout", &service]);
    for _ in 0..GONE_LOOKS {
        if runner.run(tools.launchctl, &["print", &service]).is_none() {
            return;
        }
        runner.pause(LOOK);
    }
}

// Installs the definition and starts the service. A hold a stop left is lifted first: launchd keeps
// one beyond the definition's removal and refuses to load what it holds off.
pub fn install(definition: &Definition, runner: &mut dyn Runner) -> Result<(), Failure> {
    let tools = tools();
    let file = definition.file.display().to_string();
    write_definition(definition)?;
    match definition.system {
        System::Launchd => {
            launchd_gone(definition, runner);
            runner.run(tools.launchctl, &["enable", &format!("{}/{}", tools.domain, definition.name)]);
            runner.run(tools.launchctl, &["bootstrap", &tools.domain, &file]).ok_or_else(|| failed("load the service"))?;
        }
        System::Systemd => {
            runner.run(tools.systemctl, &["--user", "daemon-reload"]).ok_or_else(|| failed("read the service"))?;
            runner.run(tools.systemctl, &["--user", "enable", &definition.name]).ok_or_else(|| failed("enable the service"))?;
            runner.run(tools.systemctl, &["--user", "restart", &definition.name]).ok_or_else(|| failed("start the service"))?;
        }
        System::TaskScheduler => {
            runner.run(&tools.schtasks, &["/Create", "/TN", &definition.name, "/XML", &file, "/F"]).ok_or_else(|| failed("register the service"))?;
            runner.run(&tools.schtasks, &["/Run", "/TN", &definition.name]).ok_or_else(|| failed("start the service"))?;
        }
    }
    Ok(())
}

pub fn remove(definition: &Definition, runner: &mut dyn Runner) -> Result<(), Failure> {
    let tools = tools();
    match definition.system {
        System::Launchd => launchd_gone(definition, runner),
        System::Systemd => {
            runner.run(tools.systemctl, &["--user", "disable", "--now", &definition.name]);
        }
        System::TaskScheduler => {
            runner.run(&tools.schtasks, &["/Change", "/TN", &definition.name, "/DISABLE"]);
            runner.run(&tools.schtasks, &["/End", "/TN", &definition.name]);
            runner.run(&tools.schtasks, &["/Delete", "/TN", &definition.name, "/F"]);
        }
    }
    let removed = match fs::remove_file(&definition.file) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err),
        _ => Ok(()),
    };
    removed.map_err(|err| Failure::failed(format!("Could not remove {}: {err}", definition.file.display())))?;
    if definition.system == System::Systemd {
        runner.run(tools.systemctl, &["--user", "daemon-reload"]);
    }
    Ok(())
}

// The system's own stop, which holds nothing.
pub fn stop(definition: &Definition, runner: &mut dyn Runner) {
    let tools = tools();
    match definition.system {
        System::Launchd => launchd_gone(definition, runner),
        System::Systemd => {
            runner.run(tools.systemctl, &["--user", "stop", &definition.name]);
        }
        System::TaskScheduler => {
            runner.run(&tools.schtasks, &["/End", "/TN", &definition.name]);
        }
    }
}

// A launchd job still loaded, whose back end ended cleanly, refuses a second bootstrap and is not
// restarted by launchd: it is started where it stands.
pub fn start(definition: &Definition, runner: &mut dyn Runner) -> Result<(), Failure> {
    let tools = tools();
    let file = definition.file.display().to_string();
    let started = match definition.system {
        System::Launchd => match runner.run(tools.launchctl, &["bootstrap", &tools.domain, &file]) {
            None => runner.run(tools.launchctl, &["kickstart", &format!("{}/{}", tools.domain, definition.name)]),
            loaded => loaded,
        },
        System::Systemd => runner.run(tools.systemctl, &["--user", "start", &definition.name]),
        System::TaskScheduler => runner.run(&tools.schtasks, &["/Run", "/TN", &definition.name]),
    };
    started.map(|_| ()).ok_or_else(|| failed("start the service"))
}

// Tells the system not to start the service again, at sign-in either. The caller then asks the back
// end to shut down and stops the service.
pub fn hold(definition: &Definition, runner: &mut dyn Runner) {
    let tools = tools();
    match definition.system {
        System::Launchd => runner.run(tools.launchctl, &["disable", &format!("{}/{}", tools.domain, definition.name)]),
        System::Systemd => runner.run(tools.systemctl, &["--user", "disable", &definition.name]),
        System::TaskScheduler => runner.run(&tools.schtasks, &["/Change", "/TN", &definition.name, "/DISABLE"]),
    };
}

pub fn release(definition: &Definition, runner: &mut dyn Runner) {
    let tools = tools();
    match definition.system {
        System::Launchd => runner.run(tools.launchctl, &["enable", &format!("{}/{}", tools.domain, definition.name)]),
        System::Systemd => runner.run(tools.systemctl, &["--user", "enable", &definition.name]),
        System::TaskScheduler => runner.run(&tools.schtasks, &["/Change", "/TN", &definition.name, "/ENABLE"]),
    };
}

fn task_state(definition: &Definition, runner: &mut dyn Runner) -> String {
    let tools = tools();
    let script = format!("(Get-ScheduledTask -TaskName '{}').State", definition.name.replace('\'', "''"));
    runner.run(&tools.powershell, &["-NoProfile", "-NonInteractive", "-Command", &script]).unwrap_or_default().trim().to_string()
}

pub fn running(definition: &Definition, runner: &mut dyn Runner) -> bool {
    let tools = tools();
    match definition.system {
        System::Launchd => runner
            .run(tools.launchctl, &["print", &format!("{}/{}", tools.domain, definition.name)])
            .is_some_and(|text| text.lines().any(|line| line.trim() == "state = running")),
        System::Systemd => runner.run(tools.systemctl, &["--user", "is-active", &definition.name]).is_some_and(|text| text.trim() == "active"),
        System::TaskScheduler => task_state(definition, runner) == "Running",
    }
}

pub fn held(definition: &Definition, runner: &mut dyn Runner) -> bool {
    let tools = tools();
    match definition.system {
        System::Launchd => runner.run(tools.launchctl, &["print-disabled", &tools.domain]).is_some_and(|text| {
            let quoted = format!("\"{}\"", definition.name);
            text.lines().any(|line| line.contains(&quoted) && (line.contains("disabled") || line.contains("=> true")))
        }),
        // `is-enabled` exits non-zero for a disabled unit, and for one that is not there.
        System::Systemd => runner.run(tools.systemctl, &["--user", "is-enabled", &definition.name]).is_none(),
        System::TaskScheduler => task_state(definition, runner) == "Disabled",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_definition_the_app_leaves_is_read_only_when_whole() {
        // A path with no drive is not a whole one on Windows.
        let home = if cfg!(windows) { "C:/home/ana" } else { "/home/ana" };
        let whole = &format!(r#"{{"v":1,"system":"linux","label":"app.mirall.backend","unit":"mirall-backend.service","task":"Mirall Back End","file":"{home}/.config/systemd/user/mirall-backend.service","text":"[Unit]\n"}}"#);
        let definition = parse(whole).expect("a definition");
        assert_eq!(definition.system, System::Systemd);
        assert_eq!(definition.name, "mirall-backend.service");
        assert_eq!(definition.text, "[Unit]\n");
        for broken in ["", "{}", &whole.replace("\"v\":1", "\"v\":2"), &whole.replace(home, "home/ana"), &whole.replace("linux", "plan9"), &whole.replace("[Unit]\\n", "")] {
            assert_eq!(parse(broken), None, "{broken}");
        }
    }

    #[test]
    fn the_hint_follows_the_three_states_of_the_service() {
        assert_eq!(state_of(None), State::Unavailable);
        let absent = Definition { system: System::Systemd, name: "x.service".into(), file: "/nonexistent/mirall/x.service".into(), text: "t".into() };
        assert_eq!(state_of(Some(&absent)), State::Off);
        let here = Definition { file: std::env::current_exe().unwrap(), ..absent };
        assert_eq!(state_of(Some(&here)), State::On);
    }
}
