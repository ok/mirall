// Turns the committed contract export into Rust constants, so a request the command names that the
// table does not hold fails the build, and takes the command's version from the app's package.json.
use serde_json::Value;
use std::{env, fs, path::Path};

fn const_name(request: &str) -> String {
    let mut out = String::new();
    for ch in request.chars() {
        if ch.is_ascii_uppercase() {
            out.push('_');
        }
        out.push(if ch.is_ascii_alphanumeric() { ch.to_ascii_uppercase() } else { '_' });
    }
    out
}

fn strings(list: &Value) -> String {
    let items: Vec<String> = list.as_array().expect("a list").iter().map(|v| format!("{:?}", v.as_str().expect("a string"))).collect();
    format!("&[{}]", items.join(", "))
}

fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let operations_file = root.join("contract/operations.json");
    let package_file = root.join("../package.json");
    println!("cargo:rerun-if-changed={}", operations_file.display());
    println!("cargo:rerun-if-changed={}", package_file.display());

    let package: Value = serde_json::from_str(&fs::read_to_string(&package_file).expect("package.json")).expect("package.json is JSON");
    println!("cargo:rustc-env=MIRALL_VERSION={}", package["version"].as_str().expect("a version"));
    println!("cargo:rustc-env=MIRALL_PRODUCT_NAME={}", package["productName"].as_str().expect("a product name"));

    let operations: Value = serde_json::from_str(&fs::read_to_string(&operations_file).expect("operations.json")).expect("operations.json is JSON");
    let mut out = String::new();
    out.push_str(&format!("pub const PROTOCOL_VERSION: u64 = {};\n", operations["protocol"]["version"]));
    out.push_str(&format!("pub const PROTOCOL_MIN: u64 = {};\n", operations["protocol"]["min"]));
    out.push_str(&format!("pub const MAX_FRAME_BYTES: usize = {};\n", operations["protocol"]["maxFrameBytes"]));
    out.push_str(&format!("pub const FOLDER_PAGE: u64 = {};\n", operations["limits"]["folderPage"]));
    out.push_str(&format!("pub const RUN_RECORD_FILE: &str = {:?};\n", operations["runRecord"]["file"].as_str().unwrap()));
    out.push_str(&format!("pub const RUN_RECORD_VERSION: u64 = {};\n", operations["runRecord"]["version"]));
    out.push_str(&format!("pub const ERROR_CODES: &[&str] = {};\n", strings(&operations["errorCodes"])));
    out.push_str(&format!("pub const IDENTITY_LOCK_CODES: &[&str] = {};\n", strings(&operations["identityLockCodes"])));

    let mut names = Vec::new();
    for (request, row) in operations["requests"].as_object().expect("requests") {
        let name = const_name(request);
        let args: Vec<String> = row["args"]
            .as_object()
            .expect("args")
            .iter()
            .map(|(arg, rule)| format!("Arg {{ name: {:?}, optional: {} }}", arg, rule["optional"].as_bool().unwrap()))
            .collect();
        out.push_str(&format!(
            "pub const {}: Op = Op {{ name: {:?}, args: &[{}] }};\n",
            name,
            request,
            args.join(", ")
        ));
        names.push(name);
    }
    out.push_str(&format!("pub const ALL: &[(&str, &Op)] = &[{}];\n", names.iter().map(|n| format!("({:?}, &{})", n, n)).collect::<Vec<_>>().join(", ")));
    fs::write(Path::new(&env::var("OUT_DIR").unwrap()).join("ops.rs"), out).expect("write ops.rs");
}
