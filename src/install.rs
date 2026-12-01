use std::{
    env,
    error::Error,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process,
};

use serde_json::{Value, json};

pub const HOST: &str = "dev.dstoc.chromectl";
pub const ORIGIN: &str = "chrome-extension://fbebcdbjhhaapckapokefcbliemflipo/";

fn absolute_env(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

fn under_home(path: &str) -> io::Result<PathBuf> {
    absolute_env("HOME")
        .map(|dir| dir.join(path))
        .ok_or_else(|| io::Error::other("Set HOME to an absolute directory"))
}

fn chrome_user_data() -> io::Result<PathBuf> {
    if let Some(dir) = absolute_env("CHROME_USER_DATA_DIR") {
        return Ok(dir);
    }
    let base = absolute_env("CHROME_CONFIG_HOME")
        .or_else(|| absolute_env("XDG_CONFIG_HOME"))
        .map(Ok)
        .unwrap_or_else(|| under_home(".config"))?;
    Ok(base.join("google-chrome"))
}

fn ensure_directory(dir: &Path, uid: u32) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    let metadata = fs::symlink_metadata(dir)?;
    if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o022 != 0 {
        return Err(io::Error::other(format!(
            "{} must be a user-owned directory that only the owner can modify",
            dir.display()
        )));
    }
    Ok(())
}

fn write_file(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    let pid = process::id();
    let mut index = 0_u64;
    loop {
        let temp = dir.join(format!(".{name}.{pid}.{index}"));
        let mut file = match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temp)
        {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                index += 1;
                continue;
            }
            result => result?,
        };
        let result = file
            .write_all(bytes)
            .and_then(|_| fs::rename(&temp, dir.join(name)));
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        return result;
    }
}

fn extension_manifest() -> Result<Vec<u8>, Box<dyn Error>> {
    let mut manifest: Value = serde_json::from_str(include_str!("../extension/manifest.json"))?;
    let version = concat!(
        env!("CARGO_PKG_VERSION_MAJOR"),
        ".",
        env!("CARGO_PKG_VERSION_MINOR"),
        ".",
        env!("CARGO_PKG_VERSION_PATCH")
    );
    for part in version.split('.') {
        part.parse::<u16>()
            .map_err(|_| "Chrome version components must fit in 16 bits")?;
    }
    // Mark the consent change for unpacked updates built before the next release.
    manifest["version"] = json!(match version {
        "0.0.0" => "0.0.0.2",
        "0.1.1" => "0.1.1.1",
        other => other,
    });
    manifest["version_name"] = json!(env!("CARGO_PKG_VERSION"));
    Ok(serde_json::to_vec_pretty(&manifest)?)
}

pub fn install() -> Result<(), Box<dyn Error>> {
    let data_home = absolute_env("XDG_DATA_HOME")
        .map(Ok)
        .unwrap_or_else(|| under_home(".local/share"))?;
    let application = data_home.join("chromectl");
    let extension = application.join("extension");
    let hosts = chrome_user_data()?.join("NativeMessagingHosts");
    let exe = env::current_exe()?;
    let registration = serde_json::to_vec_pretty(&json!({
        "name": HOST,
        "description": "Local Chrome tab control",
        "type": "stdio",
        "path": exe.to_str().ok_or("Chrome requires a UTF-8 native host path")?,
        "allowed_origins": [ORIGIN],
    }))?;
    let manifest = extension_manifest()?;
    let uid = fs::metadata("/proc/self")?.uid();
    for dir in [&application, &extension, &hosts] {
        ensure_directory(dir, uid)?;
    }
    let install_lock = File::open(&application)?;
    install_lock.lock()?;
    write_file(
        &extension,
        "consent.js",
        include_bytes!("../extension/consent.js"),
    )?;
    write_file(
        &extension,
        "worker.js",
        include_bytes!("../extension/worker.js"),
    )?;
    write_file(
        &extension,
        "permissions.js",
        include_bytes!("../extension/permissions.js"),
    )?;
    write_file(
        &extension,
        "permissions.html",
        include_bytes!("../extension/permissions.html"),
    )?;
    write_file(&extension, "manifest.json", &manifest)?;
    write_file(&hosts, &format!("{HOST}.json"), &registration)?;

    println!("Registered {HOST} in {}", hosts.display());
    println!("In each Chrome profile, open chrome://extensions and enable Developer mode.");
    println!("Choose Load unpacked and select {}", extension.display());
    Ok(())
}
