use std::{env, ffi::OsStr, process::ExitCode};

const HELP: &str = concat!(
    "Usage: chromectl --help | --version\n\n",
    "Browser integration is not implemented yet."
);

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    let arg = args.next();
    if args.next().is_none() {
        if arg.as_deref() == Some(OsStr::new("--version")) {
            println!("chromectl {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        if arg.as_deref() == Some(OsStr::new("--help")) {
            println!("{HELP}");
            return ExitCode::SUCCESS;
        }
    }
    eprintln!("{HELP}");
    ExitCode::from(2)
}
