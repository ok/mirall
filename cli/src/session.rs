// A back end a command can ask: found, greeted and checked for its lock. The ways one cannot
// serve are told apart here, each with the socket that was tried.
use crate::conn::{Connection, OpenError, RequestError};
use crate::discover;
use crate::failure::Failure;
use crate::ops::{self, Op};
use crate::service;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::{Duration, Instant};

pub const VERSION: &str = env!("MIRALL_VERSION");
const ANSWER_WITHIN: Duration = Duration::from_secs(2);
const LOOK_AGAIN: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Greeting {
    pub actor: String,
    pub app_version: String,
    pub channel: String,
    pub socket: String,
    pub identity: Value,
}

impl Greeting {
    pub fn locked(&self) -> bool {
        self.identity["locked"] == true
    }
}

pub trait Backend {
    fn greeting(&self) -> &Greeting;
    fn call(&mut self, op: &'static Op, args: Value) -> Result<Value, Failure>;
    fn next_event(&mut self, wait: Duration) -> Result<Option<Value>, Failure>;
}

pub trait Connector {
    fn connect(&mut self) -> Result<Box<dyn Backend>, Failure>;
}

pub const LOST: &str = "The connection to Mirall was lost.";

fn failure_of(err: RequestError, tried: &str) -> Failure {
    match err {
        RequestError::Backend { code, message } => Failure::Backend { code, message },
        RequestError::Silent => Failure::NotAnswering { tried: tried.to_string() },
        RequestError::Closed => Failure::failed(LOST),
        RequestError::Io(message) => Failure::failed(message),
    }
}

struct Live {
    conn: Connection,
    greeting: Greeting,
}

impl Backend for Live {
    fn greeting(&self) -> &Greeting {
        &self.greeting
    }

    fn call(&mut self, op: &'static Op, args: Value) -> Result<Value, Failure> {
        self.conn.request(op, &args, None).map_err(|err| failure_of(err, &self.greeting.socket))
    }

    fn next_event(&mut self, wait: Duration) -> Result<Option<Value>, Failure> {
        self.conn.next_event(wait).map_err(|err| failure_of(err, &self.greeting.socket))
    }
}

pub struct LiveConnector {
    pub data_dir: PathBuf,
    warned: bool,
}

impl LiveConnector {
    pub fn new(data_dir: PathBuf) -> LiveConnector {
        crate::transport::prepare();
        LiveConnector { data_dir, warned: false }
    }

    fn not_running(&self, tried: String) -> Failure {
        Failure::NotRunning { tried, hint: service::hint(&self.data_dir) }
    }

    fn open(&self, socket: &str) -> Result<Connection, Failure> {
        // A back end on Windows can drop a client that connects within milliseconds of starting;
        // one more try tells that from a refusal.
        let tries = if cfg!(windows) { 2 } else { 1 };
        let mut last = OpenError::Absent;
        for _ in 0..tries {
            match Connection::open(socket, VERSION, None, ANSWER_WITHIN) {
                Ok(conn) => return Ok(conn),
                Err(OpenError::Dropped) => last = OpenError::Dropped,
                Err(other) => {
                    last = other;
                    break;
                }
            }
        }
        Err(match last {
            OpenError::Absent => self.not_running(socket.to_string()),
            OpenError::Foreign => Failure::Foreign { tried: socket.to_string() },
            OpenError::Silent => Failure::NotAnswering { tried: socket.to_string() },
            OpenError::Dropped if cfg!(windows) => Failure::Refused { tried: socket.to_string() },
            OpenError::Dropped => self.not_running(socket.to_string()),
            OpenError::OtherVersion { theirs } => Failure::OtherVersion {
                tried: socket.to_string(),
                ours: if ops::PROTOCOL_MIN == ops::PROTOCOL_VERSION { ops::PROTOCOL_VERSION.to_string() } else { format!("{} to {}", ops::PROTOCOL_MIN, ops::PROTOCOL_VERSION) },
                theirs: theirs.map_or_else(|| "an unknown version".to_string(), |v| v.to_string()),
            },
            OpenError::Io(message) => Failure::failed(format!("Could not connect to {socket}: {message}")),
        })
    }

    fn attempt(&mut self) -> Result<Box<dyn Backend>, Failure> {
        let Some(record) = discover::find(&self.data_dir) else {
            return Err(self.not_running(discover::record_file(&self.data_dir).display().to_string()));
        };
        let mut conn = self.open(&record.socket)?;
        // A record copied with its folder names another profile's socket.
        if conn.ack.data_dir.is_none() || conn.ack.data_dir != discover::resolved(&self.data_dir) {
            return Err(self.not_running(record.socket));
        }
        if conn.ack.app_version != VERSION && !self.warned {
            self.warned = true;
            eprintln!("mirall: this command is version {VERSION}, the running Mirall is {}.", conn.ack.app_version);
        }
        let identity = conn.request(&ops::IDENTITY_STATUS, &json!({}), Some(ANSWER_WITHIN)).map_err(|err| failure_of(err, &record.socket))?;
        let greeting = Greeting { actor: conn.ack.actor.clone(), app_version: conn.ack.app_version.clone(), channel: conn.ack.channel.clone(), socket: record.socket, identity };
        Ok(Box::new(Live { conn, greeting }))
    }
}

pub fn wait_through<T>(wait: Option<Duration>, mut attempt: impl FnMut() -> Result<T, Failure>) -> Result<T, Failure> {
    let deadline = wait.map(|w| Instant::now() + w);
    loop {
        match attempt() {
            Err(failure) if failure.waits() && deadline.is_some_and(|at| Instant::now() < at) => std::thread::sleep(LOOK_AGAIN),
            other => return other,
        }
    }
}

impl Connector for LiveConnector {
    fn connect(&mut self) -> Result<Box<dyn Backend>, Failure> {
        self.attempt()
    }
}

