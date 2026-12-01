mod install;
mod native;

use std::{env, ffi::OsStr, process::ExitCode};

const HELP: &str = "Usage: chromectl install | --help | --version

  install    Install the companion extension and register the native host for this user.";

fn main() -> ExitCode {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [arg] = args.as_slice() else {
        eprintln!("{HELP}");
        return ExitCode::from(2);
    };
    let result = if arg == "--version" {
        println!("chromectl {}", env!("CARGO_PKG_VERSION"));
        Ok(())
    } else if arg == "--help" {
        println!("{HELP}");
        Ok(())
    } else if arg == "install" {
        install::install()
    } else if arg == OsStr::new(install::ORIGIN) {
        native::run().map_err(Into::into)
    } else {
        eprintln!("{HELP}");
        return ExitCode::from(2);
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("chromectl: {e}");
            ExitCode::FAILURE
        }
    }
}
