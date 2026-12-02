mod focus;
mod install;
mod native;
mod query;
mod sessions;
mod synced;
mod transport;
mod windows;

use clap::{Arg, ArgAction, Command, builder::NonEmptyStringValueParser, error::ErrorKind};
use std::{env, process::ExitCode};

fn cli() -> Command {
    let json = Arg::new("json")
        .long("json")
        .action(ArgAction::SetTrue)
        .help("Write the result as JSON");
    let query = |name, about| Command::new(name).about(about).arg(json.clone());
    let action = |name, about, value, source| {
        Command::new(name)
            .about(about)
            .arg(
                Arg::new("reference")
                    .value_name(value)
                    .help(source)
                    .required(true),
            )
            .arg(
                json.clone()
                    .help("Write JSON (the default for this command)"),
            )
    };
    Command::new("chromectl")
        .bin_name("chromectl")
        .version(env!("CARGO_PKG_VERSION"))
        .about(env!("CARGO_PKG_DESCRIPTION"))
        .subcommand_required(true)
        .arg_required_else_help(true)
        .arg(
            Arg::new("profile")
                .long("profile")
                .value_name("PROFILE_ID")
                .help("Select one connected profile for status, tabs, recent, or synced-tabs")
                .global(true)
                .value_parser(NonEmptyStringValueParser::new()),
        )
        .subcommand(
            Command::new("install")
                .about("Install the extension and register the native host for this user"),
        )
        .subcommand(query("status", "List connected Chrome profiles"))
        .subcommand(query("tabs", "List live tabs in connected profiles"))
        .subcommand(
            Command::new("windows")
                .about("Observe normal Chrome windows and their focus state")
                .arg(json.clone().required(true)),
        )
        .subcommand(
            action(
                "focus",
                "Activate a tab and request focus for its window",
                "TAB_REF",
                "Tab reference from chromectl tabs",
            )
            .arg(
                Arg::new("window-receipt")
                    .long("window-receipt")
                    .action(ArgAction::SetTrue)
                    .help("Include the reference for the window containing the activated tab"),
            ),
        )
        .subcommand(query(
            "recent",
            "List recently closed tabs and windows in opted-in profiles",
        ))
        .subcommand(action(
            "restore",
            "Reopen a recently closed tab or window in its original profile",
            "SESSION_REF",
            "Session reference from chromectl recent",
        ))
        .subcommand(query(
            "synced-tabs",
            "List tabs synced from other devices in opted-in profiles",
        ))
        .subcommand(action(
            "open-synced",
            "Open a synced page in the local profile that listed it",
            "SYNCED_TAB_REF",
            "Synced tab reference from chromectl synced-tabs",
        ))
}

fn main() -> ExitCode {
    // Chrome passes its extension origin as the only argument to the native host.
    if env::args_os().skip(1).eq([install::ORIGIN]) {
        return finish(native::run().map_err(Into::into));
    }

    let mut cli = cli();
    let matches = cli.get_matches_mut();
    let profile = matches.get_one::<String>("profile").map(String::as_str);
    let (command, options) = matches.subcommand().expect("a subcommand is required");
    match command {
        "status" | "tabs" | "recent" | "synced-tabs" => {
            let method = if command == "synced-tabs" {
                "synced_tabs"
            } else {
                command
            };
            query::run(method, profile, options.get_flag("json"))
        }
        _ if profile.is_some() => cli
            .error(
                ErrorKind::ArgumentConflict,
                format!("--profile cannot be used with {command}"),
            )
            .exit(),
        "windows" => query::run("windows", None, true),
        "install" => finish(install::install()),
        "focus" => focus::run(
            options.get_one::<String>("reference").unwrap(),
            options.get_flag("window-receipt"),
        ),
        "restore" => sessions::restore(options.get_one::<String>("reference").unwrap()),
        "open-synced" => synced::open(options.get_one::<String>("reference").unwrap()),
        _ => unreachable!("Clap validated the subcommand"),
    }
}

fn finish(result: Result<(), Box<dyn std::error::Error>>) -> ExitCode {
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("chromectl: {e}");
            ExitCode::FAILURE
        }
    }
}
