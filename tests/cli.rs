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
    let expected = format!("chromectl {}\n", env!("CARGO_PKG_VERSION"));
    for flag in ["--version", "-V"] {
        let out = run(&[flag]);
        assert!(out.status.success());
        assert_eq!(out.stdout, expected.as_bytes());
        assert!(out.stderr.is_empty());
    }
}

const COMMANDS: &[&str] = &[
    "install",
    "status",
    "tabs",
    "windows",
    "focus",
    "recent",
    "restore",
    "synced-tabs",
    "open-synced",
];

fn help(args: &[&str]) -> String {
    let out = run(args);
    assert!(out.status.success(), "{args:?}: {out:?}");
    assert!(out.stderr.is_empty(), "{args:?}");
    String::from_utf8(out.stdout).unwrap()
}

#[test]
fn top_level_help_lists_public_commands_and_options() {
    for args in [["--help"], ["-h"], ["help"]] {
        let text = help(&args);
        assert!(text.contains("Usage: chromectl"), "{args:?}");
        assert!(text.contains("Commands:") && text.contains("Options:"));
        for name in COMMANDS.iter().copied().chain(["help"]) {
            assert!(
                text.lines()
                    .any(|line| line.split_whitespace().next() == Some(name)),
                "{args:?}: missing {name}"
            );
        }
        assert!(text.contains("--profile") && text.contains("--version"));
        assert!(!text.contains("chrome-extension://"));
    }
}

#[test]
fn each_public_command_has_its_own_help() {
    for &name in COMMANDS {
        for args in [[name, "--help"], [name, "-h"], ["help", name]] {
            let text = help(&args);
            let usage = text
                .lines()
                .find(|line| line.starts_with("Usage: "))
                .unwrap();
            assert!(
                usage.starts_with(&format!("Usage: chromectl {name}")),
                "{args:?}"
            );
            match name {
                "focus" => assert!(usage.contains("<TAB_REF>")),
                "restore" => assert!(usage.contains("<SESSION_REF>")),
                "open-synced" => assert!(usage.contains("<SYNCED_TAB_REF>")),
                "windows" => assert!(usage.contains("--json")),
                _ => {}
            }
            assert!(text.contains("--help"), "{args:?}");
            if name != "install" {
                assert!(text.contains("--json"), "{args:?}");
            }
        }
    }
}

fn assert_usage(args: &[impl AsRef<OsStr> + Debug]) {
    let out = run(args);
    assert_eq!(out.status.code(), Some(2), "{args:?}");
    assert!(out.stdout.is_empty(), "{args:?}");
    assert!(!out.stderr.is_empty(), "{args:?}");
}

#[test]
fn unsupported_calls_return_usage_errors_without_data() {
    for args in [
        &[][..],
        &["help", "unknown"],
        &["tabs", "--bogus"],
        &["tabs", "--json", "--json"],
        &["tabs", "--profile"],
        &["--profile"],
        &["windows"],
        &["--profile", "other", "windows", "--json"],
        &["focus", "--json"],
        &["focus", "--window-receipt", "--json"],
        &["focus", "token", "another-token"],
        &["focus", "--unknown"],
        &["restore"],
        &["restore", "--json"],
        &["open-synced"],
        &["open-synced", "--json"],
        &["open-synced", "--other"],
        &["--profile", "other", "open-synced", "ref"],
        &["restore", "ref", "--profile", "other"],
        &["install", "--profile=other"],
        &["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"],
        &[
            "chrome-extension://fbebcdbjhhaapckapokefcbliemflipo/",
            "--parent-window=0",
        ],
    ] {
        assert_usage(args);
    }
}

fn assert_stale(args: &[&str]) {
    let out = run(args);
    assert_eq!(out.status.code(), Some(1), "{args:?}");
    assert!(out.stderr.is_empty(), "{args:?}");
    let body: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(body["schema_version"], 1);
    assert_eq!(body["error"]["code"], "stale_target", "{args:?}");
}

#[test]
fn action_flags_can_precede_or_follow_the_reference() {
    for name in ["focus", "restore", "open-synced"] {
        assert_stale(&[name, "expired", "--json"]);
        assert_stale(&[name, "--json", "expired"]);
        assert_stale(&[name, "--json", "--", "--opaque-ref"]);
    }
    assert_stale(&["focus", "expired", "--window-receipt"]);
    assert_stale(&["focus", "--window-receipt", "expired"]);
    for args in [
        ["focus", "expired", "--window-receipt", "--json"],
        ["focus", "expired", "--json", "--window-receipt"],
        ["focus", "--window-receipt", "expired", "--json"],
        ["focus", "--json", "expired", "--window-receipt"],
        ["focus", "--window-receipt", "--json", "expired"],
        ["focus", "--json", "--window-receipt", "expired"],
    ] {
        assert_stale(&args);
    }
}

#[test]
fn query_profile_options_accept_both_positions_and_value_spellings() {
    for name in ["status", "tabs", "recent", "synced-tabs"] {
        let expected = run(&["--profile", "example", name, "--json"]);
        let expected_status = if name == "status" { 0 } else { 1 };
        assert_eq!(expected.status.code(), Some(expected_status));
        assert!(expected.stderr.is_empty());
        let body: serde_json::Value = serde_json::from_slice(&expected.stdout).unwrap();
        assert_eq!(body["schema_version"], 1);
        for args in [
            &["--profile=example", name, "--json"][..],
            &[name, "--profile", "example", "--json"],
            &[name, "--json", "--profile=example"],
            &[name, "--profile", "example", "--json", "--"],
        ] {
            let out = run(args);
            assert_eq!(out.status.code(), Some(expected_status), "{args:?}");
            assert_eq!(out.stdout, expected.stdout, "{args:?}");
            assert!(out.stderr.is_empty(), "{args:?}");
        }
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
