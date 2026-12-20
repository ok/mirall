// Which Mirall a command talks to. In this version that is always the one on this computer: a name
// is accepted when it means this computer and refused otherwise. A data folder other than the
// app's is chosen separately, for development and tests.
use crate::failure::Failure;
use std::env;
use std::fs;
use std::path::PathBuf;

pub const LOCAL: &str = "local";

fn home() -> PathBuf {
    env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).unwrap_or_default()
}

fn app_data_dir() -> PathBuf {
    if cfg!(target_os = "macos") {
        home().join("Library").join("Application Support")
    } else if cfg!(windows) {
        env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| home().join("AppData").join("Roaming"))
    } else {
        env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| home().join(".config"))
    }
}

pub fn default_data_dir() -> PathBuf {
    app_data_dir().join(env!("MIRALL_PRODUCT_NAME"))
}

pub fn data_dir(storage: Option<PathBuf>) -> PathBuf {
    storage.or_else(|| env::var_os("MIRALL_STORAGE").filter(|v| !v.is_empty()).map(PathBuf::from)).unwrap_or_else(default_data_dir)
}

#[cfg(unix)]
pub fn host_name() -> String {
    let mut buf = [0u8; 256];
    let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0;
    let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
    if ok { String::from_utf8_lossy(&buf[..end]).into_owned() } else { String::new() }
}

#[cfg(windows)]
pub fn host_name() -> String {
    env::var("COMPUTERNAME").unwrap_or_default()
}

pub fn is_this_computer(name: &str, host: &str) -> bool {
    let name = name.trim().to_lowercase();
    let host = host.to_lowercase();
    let short = host.split('.').next().unwrap_or_default();
    name == LOCAL || (!host.is_empty() && (name == host || name == short))
}

fn chosen_file() -> PathBuf {
    app_data_dir().join("mirall-cli").join("target")
}

pub fn chosen() -> Option<String> {
    fs::read_to_string(chosen_file()).ok().map(|text| text.trim().to_string()).filter(|name| !name.is_empty())
}

pub fn choose(name: &str) -> Result<(), Failure> {
    let file = chosen_file();
    let saved = file.parent().map_or(Ok(()), fs::create_dir_all).and_then(|()| fs::write(&file, format!("{name}\n")));
    saved.map_err(|err| Failure::failed(format!("Could not remember the target in {}: {err}", file.display())))
}

pub fn refuse_other(name: &str) -> Failure {
    Failure::usage(format!(
        "\"{name}\" is not this computer. This version of mirall only talks to the Mirall on this computer (\"{LOCAL}\" or its host name); other computers come with pairing."
    ))
}

// The name in force: --on, then MIRALL_INSTALLATION, then what `mirall use` stored.
pub fn named(on: Option<&str>) -> Option<String> {
    on.map(str::to_string).or_else(|| env::var("MIRALL_INSTALLATION").ok().filter(|v| !v.is_empty())).or_else(chosen)
}

pub fn check(on: Option<&str>) -> Result<(), Failure> {
    match named(on) {
        Some(name) if !is_this_computer(&name, &host_name()) => Err(refuse_other(&name)),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn this_computer_answers_to_local_and_its_host_name() {
        assert!(is_this_computer("local", "studio.lan"));
        assert!(is_this_computer("Studio.LAN", "studio.lan"));
        assert!(is_this_computer("studio", "studio.lan"));
        assert!(!is_this_computer("atlas", "studio.lan"));
        assert!(!is_this_computer("", ""));
    }
}
