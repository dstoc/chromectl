mod focus;
mod install;
mod native;
mod query;
mod sessions;
mod synced;
mod transport;
mod windows;

use clap::{Arg, ArgAction, Command, builder::NonEmptyStringValueParser};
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

fn flag(name: &'static str) -> Arg {
    Arg::new(name).long(name).action(ArgAction::SetTrue)
}

fn cli() -> Command {
    let action = |name| {
        Command::new(name)
            .arg(Arg::new("reference").required(true).last(true))
            .arg(flag("json"))
    };
    Command::new("chromectl")
        .no_binary_name(true)
        .disable_help_flag(true)
        .disable_help_subcommand(true)
        .arg(flag("help").exclusive(true))
        .arg(flag("version").exclusive(true))
        .arg(
            Arg::new("profile")
                .long("profile")
                .allow_hyphen_values(true)
                .value_parser(NonEmptyStringValueParser::new()),
        )
        .subcommands(
            ["status", "tabs", "recent", "synced-tabs"]
                .map(|name| Command::new(name).arg(flag("json"))),
        )
        .subcommand(Command::new("windows").arg(flag("json").required(true)))
        .subcommand(action("focus").arg(flag("window-receipt").requires("json")))
        .subcommand(action("restore"))
        .subcommand(action("open-synced"))
        .subcommand(Command::new("install"))
}

fn run(mut args: Vec<OsString>) -> ExitCode {
    if matches!(args.as_slice(), [origin] if origin == install::ORIGIN) {
        return finish(native::run().map_err(Into::into));
    }

    // An action's first operand is opaque, including a literal "--" or "--json".
    // Pass it after Clap's end-of-options marker so it cannot become an option.
    if let [command, reference, ..] = args.as_slice()
        && matches!(command.to_str(), Some("focus" | "restore" | "open-synced"))
    {
        if (command == "focus" && reference == "--window-receipt")
            || (command != "focus" && reference == "--json")
        {
            return usage();
        }
        let reference = args.remove(1);
        args.push("--".into());
        args.push(reference);
    } else if args.last().is_some_and(|arg| arg == "--") {
        return usage();
    }

    // v1 takes the profile ID in a separate argument.
    let profile_prefix = args.first().is_some_and(|arg| arg == "--profile");
    let Ok(matches) = cli().try_get_matches_from(args) else {
        return usage();
    };
    if matches.get_flag("help") || matches.get_flag("version") {
        if matches.subcommand().is_some() {
            return usage();
        }
        if matches.get_flag("help") {
            println!("{HELP}");
        } else {
            println!("chromectl {}", env!("CARGO_PKG_VERSION"));
        }
        return ExitCode::SUCCESS;
    }

    let profile = matches.get_one::<String>("profile").map(String::as_str);
    if profile.is_some() && !profile_prefix {
        return usage();
    }
    let Some((command, options)) = matches.subcommand() else {
        return usage();
    };
    match command {
        "status" | "tabs" | "recent" | "synced-tabs" => {
            let method = if command == "synced-tabs" {
                "synced_tabs"
            } else {
                command
            };
            query::run(method, profile, options.get_flag("json"))
        }
        _ if profile.is_some() => usage(),
        "windows" => query::run("windows", None, true),
        "install" => finish(install::install()),
        "focus" => {
            let receipt = options.get_flag("window-receipt");
            if receipt && options.index_of("window-receipt") > options.index_of("json") {
                return usage();
            }
            focus::run(options.get_one::<String>("reference").unwrap(), receipt)
        }
        "restore" => sessions::restore(options.get_one::<String>("reference").unwrap()),
        "open-synced" => synced::open(options.get_one::<String>("reference").unwrap()),
        _ => usage(),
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
