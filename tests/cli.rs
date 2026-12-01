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

fn assert_help(args: &[&str], out: Output) -> String {
    assert!(out.status.success(), "{args:?}: {out:?}");
    assert!(out.stderr.is_empty(), "{args:?}");
    String::from_utf8(out.stdout).unwrap()
}

#[test]
fn top_level_help_lists_public_commands_and_options() {
    for args in [["--help"], ["-h"], ["help"]] {
        let text = assert_help(&args, run(&args));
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
            let text = assert_help(&args, run(&args));
            // Action references precede flags, and windows requires --json.
            let operands = match name {
                "focus" => " <TAB_REF>",
                "restore" => " <SESSION_REF>",
                "open-synced" => " <SYNCED_TAB_REF>",
                "windows" => " --json",
                _ => "",
            };
            assert!(
                text.contains(&format!("Usage: chromectl {name}{operands}")),
                "{args:?}"
            );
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
        &["tabs", "--bogus"],
        &["help", "unknown"],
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
        &["open-synced", "--other"],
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
    for value in ["--json", "--", "-h", "--help"] {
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
