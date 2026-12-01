use std::{
    ffi::OsStr,
    fmt::Debug,
    os::unix::ffi::OsStrExt,
    process::{Command, Output},
};

fn run(args: &[impl AsRef<OsStr>]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_chromectl"))
        .args(args)
        .env_clear()
        .output()
        .unwrap()
}

#[test]
fn version_uses_stdout() {
    let out = run(&["--version"]);
    assert!(out.status.success());
    let expected = format!("chromectl {}\n", env!("CARGO_PKG_VERSION"));
    assert_eq!(out.stdout, expected.as_bytes());
    assert!(out.stderr.is_empty());
}

#[test]
fn help_lists_the_installer() {
    let out = run(&["--help"]);
    assert!(out.status.success());
    let help = String::from_utf8(out.stdout).unwrap();
    assert!(help.contains("chromectl install"));
    assert!(out.stderr.is_empty());
}

fn assert_usage(args: &[impl AsRef<OsStr> + Debug]) {
    let out = run(args);
    assert_eq!(out.status.code(), Some(2), "{args:?}");
    assert!(out.stdout.is_empty(), "{args:?}");
    assert_eq!(
        out.stderr,
        include_bytes!("../fixtures/v1/help.txt"),
        "{args:?}"
    );
}

#[test]
fn unsupported_calls_return_usage_errors_without_data() {
    for args in [
        &[][..],
        &["tabs", "--bogus"],
        &["-h"],
        &["-V"],
        &["help", "tabs"],
        &["tabs", "--help"],
        &["--", "tabs"],
        &["tabs", "--"],
        &["--profile=example", "tabs"],
        &["tabs", "--profile", "example"],
        &["--profile", "", "tabs"],
        &["--json", "tabs"],
        &["tabs", "--json", "--json"],
        &["windows"],
        &["--profile", "other", "windows", "--json"],
        &["focus", "--window-receipt", "--json"],
        &["focus", "token", "--window-receipt"],
        &["focus", "token", "--json", "--window-receipt"],
        &["restore", "--json"],
        &["restore"],
        &["open-synced"],
        &["open-synced", "--json"],
        &["--profile", "id", "open-synced", "ref"],
        &["restore", "token", "--wrong"],
        &["--profile", "other", "restore", "token"],
        &["--version", "extra"],
        &["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"],
        &[
            "chrome-extension://fbebcdbjhhaapckapokefcbliemflipo/",
            "--parent-window=0",
        ],
    ] {
        assert_usage(args);
    }
}

#[test]
fn positional_references_can_start_with_hyphens() {
    for args in [
        &["focus", "--json"][..],
        &["focus", "--json", "--window-receipt", "--json"],
        &["restore", "--window-receipt", "--json"],
        &["open-synced", "--help"],
        &["open-synced", "--"],
        &["restore", ""],
    ] {
        let out = run(args);
        assert_eq!(out.status.code(), Some(1), "{args:?}");
        assert!(out.stderr.is_empty(), "{args:?}");
        let body: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(body["error"]["code"], "stale_target", "{args:?}");
    }
}

#[test]
fn profile_value_can_resemble_a_flag_or_separator() {
    let expected = run(&["status", "--json"]);
    assert!(expected.status.success());
    for value in ["--json", "--", "-h"] {
        let out = run(&["--profile", value, "status", "--json"]);
        assert!(out.status.success(), "{value:?}");
        assert_eq!(out.stdout, expected.stdout, "{value:?}");
        assert!(out.stderr.is_empty(), "{value:?}");
    }
}

#[test]
fn invalid_utf8_is_a_usage_error_in_each_argument_position() {
    let invalid = OsStr::from_bytes(b"\xff");
    for args in [
        vec![invalid],
        vec!["--profile".as_ref(), invalid, "tabs".as_ref()],
        vec!["focus".as_ref(), invalid],
        vec!["status".as_ref(), invalid],
    ] {
        assert_usage(&args);
    }
}
