// One connection to a back end: the hello, requests and their answers, and the events between them.
use crate::ops::{self, Op};
use crate::transport::{self, Dial, Received, Transport};
use serde_json::{json, Map, Value};
use std::collections::VecDeque;
use std::time::{Duration, Instant};

const MAX_QUEUED_EVENTS: usize = 4096;
// A frame that never ends must not fill the memory. Far above the largest answer there is, an
// exported activity log: the limit on what a client may send does not hold for what it is sent.
const MAX_ANSWER_BYTES: usize = 256 * 1024 * 1024;

#[derive(Debug, Clone, Default)]
pub struct Ack {
    pub app_version: String,
    pub channel: String,
    pub data_dir: Option<String>,
    pub actor: String,
    pub head: u64,
}

#[derive(Debug)]
pub enum OpenError {
    Absent,
    Foreign,
    Silent,
    Dropped,
    OtherVersion { theirs: Option<u64> },
    Io(String),
}

#[derive(Debug)]
pub enum RequestError {
    Backend { code: String, message: String },
    Silent,
    Closed,
    Io(String),
}

enum Frame {
    Line(Value),
    Timeout,
    Closed,
}

pub struct Connection {
    transport: Box<dyn Transport>,
    pending: Vec<u8>,
    // How much of `pending` is known to hold no line end.
    searched: usize,
    next_id: u64,
    events: VecDeque<Value>,
    pub ack: Ack,
    pub last_seq: u64,
}

pub fn hello_frame(version: &str, cursor: Option<(&str, u64)>) -> Value {
    let mut frame = json!({
        "type": "hello",
        "protocolVersion": ops::PROTOCOL_VERSION,
        "protocolMin": ops::PROTOCOL_MIN,
        "protocolMax": ops::PROTOCOL_VERSION,
        "client": { "kind": "cli", "name": "mirall", "version": version },
    });
    if let Some((epoch, since)) = cursor {
        frame["cursor"] = json!({ "epoch": epoch, "since": since });
    }
    frame
}

pub fn request_frame(id: &str, op: &Op, args: &Value) -> Result<Value, String> {
    let empty = Map::new();
    let given = args.as_object().unwrap_or(&empty);
    for name in given.keys() {
        if !op.args.iter().any(|arg| arg.name == name) {
            return Err(format!("{} takes no argument named {}", op.name, name));
        }
    }
    for arg in op.args {
        if !arg.optional && given.get(arg.name).map_or(true, Value::is_null) {
            return Err(format!("{} needs the argument {}", op.name, arg.name));
        }
    }
    let mut frame = Map::new();
    frame.insert("id".into(), json!(id));
    frame.insert("type".into(), json!(op.name));
    for (name, value) in given {
        if !value.is_null() {
            frame.insert(name.clone(), value.clone());
        }
    }
    Ok(Value::Object(frame))
}

pub fn keepalive_ack() -> Value {
    json!({ "type": "keepalive-ack" })
}

pub fn answer_of(mut frame: Value) -> Result<Value, RequestError> {
    let message = frame["error"].as_str().unwrap_or_default().to_string();
    if let Some(code) = frame["code"].as_str() {
        return Err(RequestError::Backend { code: code.to_string(), message });
    }
    if !frame["error"].is_null() {
        return Err(RequestError::Backend { code: "UNKNOWN".into(), message });
    }
    Ok(frame["data"].take())
}

pub fn read_ack(frame: &Value) -> Result<Ack, OpenError> {
    if frame["ok"] != true {
        return Err(OpenError::OtherVersion { theirs: frame["ours"].as_u64() });
    }
    let text = |field: &str| frame[field].as_str().unwrap_or_default().to_string();
    Ok(Ack {
        app_version: text("appVersion"),
        channel: text("channel"),
        data_dir: frame["dataDir"].as_str().map(str::to_string),
        actor: text("actor"),
        head: frame["head"].as_u64().unwrap_or(0),
    })
}

impl Connection {
    pub fn open(socket: &str, version: &str, cursor: Option<(&str, u64)>, answer_within: Duration) -> Result<Connection, OpenError> {
        let transport = match transport::dial(socket) {
            Ok(Dial::Connected(transport)) => transport,
            Ok(Dial::Absent) => return Err(OpenError::Absent),
            Ok(Dial::Foreign) => return Err(OpenError::Foreign),
            Err(err) => return Err(OpenError::Io(err.to_string())),
        };
        let mut conn = Connection { transport, pending: Vec::new(), searched: 0, next_id: 0, events: VecDeque::new(), ack: Ack::default(), last_seq: cursor.map_or(0, |c| c.1) };
        if conn.write(&hello_frame(version, cursor)).is_err() {
            return Err(OpenError::Dropped);
        }
        let deadline = Instant::now() + answer_within;
        loop {
            match conn.read_frame(deadline.saturating_duration_since(Instant::now())) {
                Ok(Frame::Line(frame)) if frame["type"] == "hello-ack" => {
                    conn.ack = read_ack(&frame)?;
                    if conn.last_seq == 0 {
                        conn.last_seq = conn.ack.head;
                    }
                    return Ok(conn);
                }
                Ok(Frame::Line(frame)) => conn.keep(frame),
                Ok(Frame::Timeout) => return Err(OpenError::Silent),
                Ok(Frame::Closed) => return Err(OpenError::Dropped),
                Err(err) => return Err(OpenError::Io(err)),
            }
        }
    }

    fn write(&mut self, frame: &Value) -> std::io::Result<()> {
        let mut line = frame.to_string();
        line.push('\n');
        self.transport.send(line.as_bytes())
    }

    fn keep(&mut self, frame: Value) {
        if let Some(seq) = frame["seq"].as_u64() {
            self.last_seq = seq;
        }
        if self.events.len() == MAX_QUEUED_EVENTS {
            self.events.pop_front();
        }
        self.events.push_back(frame);
    }

    fn take_line(&mut self) -> Option<Vec<u8>> {
        let Some(found) = self.pending[self.searched..].iter().position(|b| *b == b'\n') else {
            self.searched = self.pending.len();
            return None;
        };
        let end = self.searched + found;
        self.searched = 0;
        let mut line: Vec<u8> = self.pending.drain(..=end).collect();
        line.pop();
        Some(line)
    }

    // The next frame that is not the back end asking whether this client is still there.
    fn read_frame(&mut self, wait: Duration) -> Result<Frame, String> {
        let deadline = Instant::now() + wait;
        let mut buf = [0u8; 16 * 1024];
        loop {
            while let Some(line) = self.take_line() {
                let Ok(frame) = serde_json::from_slice::<Value>(&line) else { continue };
                if frame["type"] == "keepalive" {
                    self.write(&keepalive_ack()).map_err(|err| err.to_string())?;
                    continue;
                }
                return Ok(Frame::Line(frame));
            }
            if self.pending.len() > MAX_ANSWER_BYTES {
                return Err("the back end sent a frame over the size limit".into());
            }
            match self.transport.receive(&mut buf, deadline.saturating_duration_since(Instant::now())) {
                Ok(Received::Data(n)) => self.pending.extend_from_slice(&buf[..n]),
                Ok(Received::Timeout) => {
                    if Instant::now() >= deadline {
                        return Ok(Frame::Timeout);
                    }
                }
                Ok(Received::Closed) => return Ok(Frame::Closed),
                Err(err) => return Err(err.to_string()),
            }
        }
    }

    pub fn request(&mut self, op: &Op, args: &Value, answer_within: Option<Duration>) -> Result<Value, RequestError> {
        self.next_id += 1;
        let id = self.next_id.to_string();
        let frame = request_frame(&id, op, args).map_err(RequestError::Io)?;
        // The back end drops a longer frame unread, and no answer would ever come.
        if frame.to_string().len() > ops::MAX_FRAME_BYTES {
            return Err(RequestError::Io("this request is too long to send".into()));
        }
        if self.write(&frame).is_err() {
            return Err(RequestError::Closed);
        }
        let deadline = answer_within.map(|wait| Instant::now() + wait);
        loop {
            let wait = deadline.map_or(Duration::from_secs(3600), |at| at.saturating_duration_since(Instant::now()));
            match self.read_frame(wait).map_err(RequestError::Io)? {
                Frame::Line(frame) if frame["type"] == "response" && frame["id"] == id.as_str() => return answer_of(frame),
                Frame::Line(frame) => self.keep(frame),
                Frame::Timeout if deadline.is_some() => return Err(RequestError::Silent),
                Frame::Timeout => {}
                Frame::Closed => return Err(RequestError::Closed),
            }
        }
    }

    pub fn next_event(&mut self, wait: Duration) -> Result<Option<Value>, RequestError> {
        if let Some(event) = self.events.pop_front() {
            return Ok(Some(event));
        }
        match self.read_frame(wait).map_err(RequestError::Io)? {
            Frame::Line(frame) => {
                self.keep(frame);
                Ok(self.events.pop_front())
            }
            Frame::Timeout => Ok(None),
            Frame::Closed => Err(RequestError::Closed),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The frames the app's own tests hold its protocol to (test/unit/contract-operations.test.js).
    fn recorded() -> Value {
        serde_json::from_str(include_str!("../contract/frames.json")).expect("the recorded frames")
    }

    #[test]
    fn the_hello_and_the_request_are_the_recorded_frames() {
        let frames = recorded();
        assert_eq!(frames["hello"]["client"]["version"], env!("MIRALL_VERSION"), "record the frames again for this version");
        assert_eq!(hello_frame(env!("MIRALL_VERSION"), None), frames["hello"]);
        let request = request_frame("1", &ops::BACKUP_CHECK_FOLDER, &json!({ "folder": "/Volumes/Backup" })).unwrap();
        assert_eq!(request, frames["request"]);
        assert_eq!(keepalive_ack(), frames["keepaliveAck"]);
    }

    #[test]
    fn a_request_with_an_unknown_or_a_missing_argument_is_never_sent() {
        assert!(request_frame("1", &ops::BACKUP_CHECK_FOLDER, &json!({})).is_err());
        assert!(request_frame("1", &ops::BACKUP_CHECK_FOLDER, &json!({ "folder": "/a", "other": 1 })).is_err());
        assert_eq!(request_frame("1", &ops::SPACE_UPDATE, &json!({ "spaceId": "s1", "name": null })).unwrap(), json!({ "id": "1", "type": "space:update", "spaceId": "s1" }));
    }

    #[test]
    fn the_recorded_answers_read_as_an_acceptance_a_refusal_a_result_and_a_failure() {
        let frames = recorded();
        let ack = read_ack(&frames["helloAck"]).ok().expect("an acceptance");
        assert_eq!((ack.app_version.as_str(), ack.channel.as_str(), ack.data_dir.as_deref(), ack.actor.as_str()), (env!("MIRALL_VERSION"), "production", Some("/data/mirall"), ""));
        assert!(matches!(read_ack(&frames["helloRefused"]), Err(OpenError::OtherVersion { theirs: Some(5) })));
        assert_eq!(answer_of(frames["response"].clone()).ok(), Some(frames["response"]["data"].clone()));
        match answer_of(frames["failure"].clone()) {
            Err(RequestError::Backend { code, message }) => assert_eq!((code.as_str(), message.as_str()), ("INVALID_ARGUMENT", "missing required field: folder")),
            _ => panic!("the recorded failure read as something else"),
        }
    }

    // Hands out what the back end wrote, one read at a time.
    struct Wire {
        left: Vec<u8>,
        at: usize,
        sent: usize,
    }

    impl Transport for Wire {
        fn send(&mut self, bytes: &[u8]) -> std::io::Result<()> {
            self.sent += bytes.len();
            Ok(())
        }

        fn receive(&mut self, buf: &mut [u8], _wait: Duration) -> std::io::Result<Received> {
            let n = buf.len().min(self.left.len() - self.at);
            if n == 0 {
                return Ok(Received::Closed);
            }
            buf[..n].copy_from_slice(&self.left[self.at..self.at + n]);
            self.at += n;
            Ok(Received::Data(n))
        }
    }

    fn connected(wire: String) -> Connection {
        Connection { transport: Box::new(Wire { left: wire.into_bytes(), at: 0, sent: 0 }), pending: Vec::new(), searched: 0, next_id: 0, events: VecDeque::new(), ack: Ack::default(), last_seq: 0 }
    }

    // The limit on what a client sends says nothing about an answer: an exported activity log is
    // tens of megabytes in one frame.
    #[test]
    fn an_answer_far_over_the_request_limit_is_read_whole() {
        let row = "x".repeat(ops::MAX_FRAME_BYTES);
        let answer = json!({ "id": "1", "type": "response", "data": vec![row.as_str(); 24] });
        let mut conn = connected(format!("{answer}\n{}\n", json!({ "type": "event:state", "seq": 7 })));
        let started = Instant::now();
        let data = conn.request(&ops::SPACES_LIST, &json!({}), None).ok().expect("the answer");
        assert_eq!(data.as_array().map(Vec::len), Some(24));
        assert!(started.elapsed() < Duration::from_secs(20), "the bytes already searched are searched again: {:?}", started.elapsed());
        assert_eq!(conn.next_event(Duration::ZERO).ok().flatten().map(|event| event["seq"].clone()), Some(json!(7)), "what follows is read as its own frame");
    }

    #[test]
    fn a_request_over_the_limit_is_refused_here_and_not_sent() {
        let mut conn = connected(String::new());
        let folder = "x".repeat(ops::MAX_FRAME_BYTES);
        assert!(matches!(conn.request(&ops::BACKUP_CHECK_FOLDER, &json!({ "folder": folder }), None), Err(RequestError::Io(_))));
    }
}
