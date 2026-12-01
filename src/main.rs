mod focus;
mod install;
mod native;
mod query;
mod sessions;
mod synced;
mod transport;
mod windows;

use std::{env, ffi::OsString, process::ExitCode};

const HELP: &str = "Usage: chromectl install
       chromectl [--profile PROFILE_ID] status [--json]
       chromectl [--profile PROFILE_ID] tabs [--json]
       chromectl windows --json
       chromectl focus TAB_REF [--json]
       chromectl focus TAB_REF --window-receipt --json
       chromectl [--profile PROFILE_ID] recent [--json]
       chromectl restore SESSION_REF [--json]
       chromectl [--profile PROFILE_ID] synced-tabs [--json]
       chromectl open-synced SYNCED_TAB_REF [--json]
       chromectl --help | --version

  install    Install the companion extension and register the native host for this user.
  status     List connected Chrome profiles.
  tabs       List live tabs in the connected profiles.
  windows    Observe normal Chrome windows and their focus state.
  focus      Activate the selected tab and request focus for its window.
  recent     List recently closed tabs and windows from opted-in profiles.
  restore    Reopen the selected tab or whole window in its original profile.
  synced-tabs  List tabs synced from other devices.
  open-synced  Open the selected synced page in the issuing local profile.";

fn usage() -> ExitCode {
    eprintln!("{HELP}");
    ExitCode::from(2)
}

fn run(args: &[OsString]) -> ExitCode {
    if let [command, reference, flags @ ..] = args
        && matches!(command.to_str(), Some("focus" | "restore" | "open-synced"))
    {
        let window_receipt = command == "focus"
            && matches!(flags, [opt, flag] if opt == "--window-receipt" && flag == "--json");
        if (command == "focus" && reference == "--window-receipt")
            || (command != "focus" && reference == "--json")
            || (!flags.is_empty()
                && !window_receipt
                && !matches!(flags, [flag] if flag == "--json"))
        {
            return usage();
        }
        return match reference.to_str() {
            Some(reference) if command == "restore" => sessions::restore(reference),
            Some(reference) if command == "open-synced" => synced::open(reference),
            Some(reference) => focus::run(reference, window_receipt),
            None => usage(),
        };
    }
    let (profile, command) = match args {
        [flag, id, rest @ ..] if flag == "--profile" => match id.to_str() {
            Some(id) if !id.is_empty() => (Some(id), rest),
            _ => return usage(),
        },
        _ => (None, args),
    };
    let (command, json) = match command {
        [command] => (command.to_str(), false),
        [command, flag] if flag == "--json" => (command.to_str(), true),
        _ => return usage(),
    };
    if command == Some("synced-tabs") {
        return query::run("synced_tabs", profile, json);
    }
    if let Some(method @ ("tabs" | "status" | "recent")) = command {
        return query::run(method, profile, json);
    }
    if command == Some("windows") && json && profile.is_none() {
        return query::run("windows", None, true);
    }
    if profile.is_some() || json {
        return usage();
    }
    let result = match command {
        Some("--version") => {
            println!("chromectl {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        Some("--help") => {
            println!("{HELP}");
            Ok(())
        }
        Some("install") => install::install(),
        Some(install::ORIGIN) => native::run().map_err(Into::into),
        _ => return usage(),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("chromectl: {e}");
            ExitCode::FAILURE
        }
    }
}

fn main() -> ExitCode {
    run(&env::args_os().skip(1).collect::<Vec<_>>())
}
