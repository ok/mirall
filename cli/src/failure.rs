use crate::error_text;

pub const EXIT_FAILED: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_NOT_RUNNING: i32 = 3;
pub const EXIT_NOT_ANSWERING: i32 = 4;
pub const EXIT_OTHER_VERSION: i32 = 5;
pub const EXIT_LOCKED: i32 = 6;
pub const EXIT_REFUSED: i32 = 7;

#[derive(Debug, Clone, PartialEq)]
pub enum Failure {
    Usage(String),
    NotRunning { tried: String, hint: String },
    NotAnswering { tried: String },
    OtherVersion { tried: String, ours: String, theirs: String },
    Locked { code: Option<String> },
    Refused { tried: String },
    Foreign { tried: String },
    Backend { code: String, message: String },
    Failed(String),
}

impl Failure {
    pub fn failed(message: impl Into<String>) -> Failure {
        Failure::Failed(message.into())
    }

    pub fn usage(message: impl Into<String>) -> Failure {
        Failure::Usage(message.into())
    }

    pub fn exit_code(&self) -> i32 {
        match self {
            Failure::Usage(_) => EXIT_USAGE,
            Failure::NotRunning { .. } => EXIT_NOT_RUNNING,
            Failure::NotAnswering { .. } => EXIT_NOT_ANSWERING,
            Failure::OtherVersion { .. } => EXIT_OTHER_VERSION,
            Failure::Locked { .. } => EXIT_LOCKED,
            Failure::Refused { .. } | Failure::Foreign { .. } => EXIT_REFUSED,
            Failure::Backend { .. } | Failure::Failed(_) => EXIT_FAILED,
        }
    }

    pub fn code(&self) -> &str {
        match self {
            Failure::Usage(_) => "USAGE",
            Failure::NotRunning { .. } => "NOT_RUNNING",
            Failure::NotAnswering { .. } => "NOT_ANSWERING",
            Failure::OtherVersion { .. } => "OTHER_VERSION",
            Failure::Locked { .. } => "LOCKED",
            Failure::Refused { .. } | Failure::Foreign { .. } => "REFUSED",
            Failure::Backend { code, .. } => code,
            Failure::Failed(_) => "FAILED",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Failure::Usage(message) | Failure::Failed(message) => message.clone(),
            Failure::NotRunning { tried, hint } => format!("Mirall is not running (tried {tried}). {hint}"),
            Failure::NotAnswering { tried } => {
                format!("Mirall is running but did not answer (tried {tried}). It may still be starting; --wait waits for it.")
            }
            Failure::OtherVersion { tried, ours, theirs } => format!(
                "Mirall is running another version: this command speaks protocol {ours}, the back end {theirs} (tried {tried}). Install the command line again from Mirall's settings, or restart Mirall."
            ),
            Failure::Locked { code } => error_text::locked(code.as_deref()),
            Failure::Refused { tried } => format!(
                "Mirall closed the connection without an answer (tried {tried}). It serves only the user it runs as, from that user's own session."
            ),
            Failure::Foreign { tried } => format!(
                "A Mirall back end is running there, but not as you: it was started as an administrator or by another user, and this command uses only your own (tried {tried}). Quit that one and open Mirall the usual way."
            ),
            Failure::Backend { code, message } => error_text::for_code(code, message),
        }
    }

    pub fn waits(&self) -> bool {
        matches!(self, Failure::NotRunning { .. } | Failure::NotAnswering { .. } | Failure::Locked { .. })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // REGRESSION (FIX-CLI-FOREIGN: a back end started elevated was reported as "not running")
    #[test]
    fn a_back_end_that_is_not_this_users_is_not_reported_as_absent() {
        let foreign = Failure::Foreign { tried: r"\\.\pipe\mirall-1".to_string() };
        assert_eq!(foreign.exit_code(), EXIT_REFUSED);
        assert_eq!(foreign.code(), "REFUSED");
        assert!(foreign.message().contains("is running there, but not as you"));
        assert!(!foreign.waits(), "waiting does not change whose it is");
    }
}
