mod focus;
mod install;
mod native;
mod query;
mod sessions;
mod synced;
mod transport;
mod windows;

use clap::{Arg, ArgAction, Command, builder::NonEmptyStringValueParser, error::ErrorKind};
use std::{env, ffi::OsString, process::ExitCode};

fn cli() -> Command {
    let json = Arg::new("json")
        .long("json")
        .action(ArgAction::SetTrue)
        .help("Write the result as JSON");
    let query = |name, about| Command::new(name).about(about).arg(json.clone());
    // v1 actions take the reference first. Clap normally shows options first in usage.
    let action = |name, about, usage, value, source| {
        Command::new(name)
            .about(about)
            .override_usage(usage)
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
        .no_binary_name(true)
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
                .allow_hyphen_values(true)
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
                "chromectl focus <TAB_REF> [--window-receipt --json | --json]",
                "TAB_REF",
                "Tab reference from chromectl tabs",
            )
            .arg(
                Arg::new("window-receipt")
                    .long("window-receipt")
                    .action(ArgAction::SetTrue)
                    .requires("json")
                    .help("Include the containing window reference. Follow with --json"),
            ),
        )
        .subcommand(query(
            "recent",
            "List recently closed tabs and windows in opted-in profiles",
        ))
        .subcommand(action(
            "restore",
            "Reopen a recently closed tab or window in its original profile",
            "chromectl restore <SESSION_REF> [--json]",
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
            "chromectl open-synced <SYNCED_TAB_REF> [--json]",
            "SYNCED_TAB_REF",
            "Synced tab reference from chromectl synced-tabs",
        ))
}

fn run(mut args: Vec<OsString>) -> ExitCode {
    if matches!(args.as_slice(), [origin] if origin == install::ORIGIN) {
        return finish(native::run().map_err(Into::into));
    }

    let mut cli = cli();
    // v1 treats a flag-looking first action operand as an opaque reference.
    // Reserve the help flags for Clap and pass other such values after its separator.
    if let [command, reference, ..] = args.as_slice()
        && let Some(command @ ("focus" | "restore" | "open-synced")) = command.to_str()
        && reference.as_encoded_bytes().starts_with(b"-")
        && reference != "--help"
        && reference != "-h"
    {
        if (command == "focus" && reference == "--window-receipt")
            || (command != "focus" && reference == "--json")
        {
            cli.find_subcommand_mut(command)
                .unwrap()
                .error(
                    ErrorKind::MissingRequiredArgument,
                    "pass the reference immediately after the command",
                )
                .exit();
        }
        let reference = args.remove(1);
        args.push("--".into());
        args.push(reference);
    } else if args.last().is_some_and(|arg| arg == "--") {
        cli.error(ErrorKind::UnknownArgument, "unexpected trailing '--'")
            .exit();
    }

    let matches = match cli.try_get_matches_from_mut(&args) {
        Ok(matches) => matches,
        Err(err) if err.kind() == ErrorKind::DisplayVersion && args.len() != 1 => cli
            .error(
                ErrorKind::ArgumentConflict,
                "use the version flag on its own",
            )
            .exit(),
        Err(err) => err.exit(),
    };
    let profile = matches.get_one::<String>("profile").map(String::as_str);
    if profile.is_some() && args[0] != "--profile" {
        cli.error(
            ErrorKind::InvalidValue,
            "pass the profile ID as a separate argument after --profile",
        )
        .exit();
    }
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
        "focus" => {
            let receipt = options.get_flag("window-receipt");
            if receipt && options.index_of("window-receipt") > options.index_of("json") {
                cli.find_subcommand_mut("focus")
                    .unwrap()
                    .error(
                        ErrorKind::ArgumentConflict,
                        "pass --window-receipt before --json",
                    )
                    .exit();
            }
            focus::run(options.get_one::<String>("reference").unwrap(), receipt)
        }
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

fn main() -> ExitCode {
    run(env::args_os().skip(1).collect())
}
