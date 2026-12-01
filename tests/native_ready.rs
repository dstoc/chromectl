use serde_json::json;
use std::{
    fs,
    io::Write,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Command, Output, Stdio},
};

fn hello(runtime: &Path, stdout: Stdio) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_chromectl"))
        .arg("chrome-extension://fbebcdbjhhaapckapokefcbliemflipo/")
        .env_clear()
        .env("XDG_RUNTIME_DIR", runtime)
        .stdin(Stdio::piped())
        .stdout(stdout)
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let message = json!({
        "protocol_version": 1, "id": 73, "method": "hello",
        "params": {"version_name": env!("CARGO_PKG_VERSION")}
    })
    .to_string();
    let mut input = child.stdin.take().unwrap();
    input
        .write_all(&(message.len() as u32).to_ne_bytes())
        .unwrap();
    input.write_all(message.as_bytes()).unwrap();
    drop(input);
    child.wait_with_output().unwrap()
}

#[test]
fn failed_registration_and_failed_acknowledgement_leave_no_endpoint() {
    let runtime = std::env::temp_dir().join(format!("chromectl-readiness-{}", std::process::id()));
    fs::create_dir(&runtime).unwrap();
    fs::set_permissions(&runtime, fs::Permissions::from_mode(0o755)).unwrap();
    let failed = hello(&runtime, Stdio::piped());
    assert_eq!(failed.status.code(), Some(1));
    assert!(
        failed.stdout.is_empty(),
        "acknowledged a failed registration"
    );
    assert!(!runtime.join("chromectl").exists());

    fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();
    // The Linux full device rejects every write, including the handshake reply.
    let full = fs::OpenOptions::new()
        .write(true)
        .open("/dev/full")
        .unwrap();
    let failed = hello(&runtime, Stdio::from(full));
    assert_eq!(failed.status.code(), Some(1));
    assert_eq!(fs::read_dir(runtime.join("chromectl")).unwrap().count(), 0);
    fs::remove_dir_all(runtime).unwrap();
}
