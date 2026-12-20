#[derive(Debug)]
pub struct Arg {
    pub name: &'static str,
    pub optional: bool,
}

#[derive(Debug)]
pub struct Op {
    pub name: &'static str,
    pub args: &'static [Arg],
}

// Every request of the contract is a constant here, the ones no command sends too: the coverage
// test holds each one to a command or to the list of what stays with the app.
#[allow(dead_code)]
mod generated {
    use super::{Arg, Op};
    include!(concat!(env!("OUT_DIR"), "/ops.rs"));
}

pub use generated::*;
