use std::process::{Command, Output};

fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_chromectl"))
        .args(args)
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

#[test]
fn unsupported_calls_return_usage_errors_without_data() {
    for args in [
        &[][..],
        &["tabs", "--bogus"],
        &["windows"],
        &["--profile", "other", "windows", "--json"],
        &["focus", "--window-receipt", "--json"],
        &["focus", "token", "--window-receipt"],
        &["restore"],
        &["open-synced"],
        &["open-synced", "--json"],
        &["--profile", "id", "open-synced", "ref"],
        &["restore", "token", "--wrong"],
        &["--profile", "other", "restore", "token"],
        &["--version", "extra"],
        &["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"],
    ] {
        let out = run(args);
        assert_eq!(out.status.code(), Some(2));
        assert!(out.stdout.is_empty());
        assert!(!out.stderr.is_empty());
    }
}
