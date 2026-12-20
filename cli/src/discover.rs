// Finding the back end that serves a data folder. A running back end leaves a run record beside its
// lock; the socket it names is used only when the record's folder and the socket are this user's.
use crate::ops;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq)]
pub struct RunRecord {
    pub socket: String,
    pub pid: u64,
    pub version: String,
}

pub fn record_file(data_dir: &Path) -> PathBuf {
    data_dir.join("run").join(ops::RUN_RECORD_FILE)
}

pub fn parse_record(text: &str) -> Option<RunRecord> {
    let raw: Value = serde_json::from_str(text).ok()?;
    if raw.get("v")?.as_u64()? != ops::RUN_RECORD_VERSION {
        return None;
    }
    let socket = raw.get("socket")?.as_str()?;
    let pid = raw.get("pid")?.as_u64()?;
    let version = raw.get("version")?.as_str()?;
    if socket.is_empty() || pid == 0 || version.is_empty() {
        return None;
    }
    Some(RunRecord { socket: socket.to_string(), pid, version: version.to_string() })
}

#[cfg(unix)]
fn private_dir(dir: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(meta) = fs::symlink_metadata(dir) else { return false };
    meta.file_type().is_dir() && meta.uid() == unsafe { libc::getuid() } && meta.mode() & 0o077 == 0
}

#[cfg(unix)]
fn ours(record: &Path, socket: &str) -> bool {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let socket = Path::new(socket);
    let (Some(record_dir), Some(socket_dir)) = (record.parent(), socket.parent()) else { return false };
    if !socket.is_absolute() || !private_dir(record_dir) || !private_dir(socket_dir) {
        return false;
    }
    fs::symlink_metadata(socket).is_ok_and(|meta| meta.file_type().is_socket() && meta.uid() == unsafe { libc::getuid() })
}

// A pipe's owner is read from the connection itself (transport.rs).
#[cfg(windows)]
fn ours(_record: &Path, socket: &str) -> bool {
    socket.starts_with(r"\\.\pipe\")
}

pub fn find(data_dir: &Path) -> Option<RunRecord> {
    let file = record_file(data_dir);
    let record = parse_record(&fs::read_to_string(&file).ok()?)?;
    ours(&file, &record.socket).then_some(record)
}

// The folder as the back end states its own: resolved, so two spellings of one folder compare equal.
pub fn resolved(data_dir: &Path) -> Option<String> {
    let real = fs::canonicalize(data_dir).ok()?;
    let text = real.to_str()?;
    Some(text.strip_prefix(r"\\?\").unwrap_or(text).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_record_is_read_only_when_whole() {
        let whole = r#"{"v":1,"socket":"/data/run/daemon.sock","pid":42,"version":"1.16.0"}"#;
        assert_eq!(parse_record(whole), Some(RunRecord { socket: "/data/run/daemon.sock".into(), pid: 42, version: "1.16.0".into() }));
        for broken in ["", "[]", r#"{"v":2,"socket":"/s","pid":1,"version":"1"}"#, r#"{"v":1,"socket":"","pid":1,"version":"1"}"#, r#"{"v":1,"socket":"/s","pid":0,"version":"1"}"#, r#"{"v":1,"socket":"/s","pid":1}"#] {
            assert_eq!(parse_record(broken), None, "{broken}");
        }
    }
}
