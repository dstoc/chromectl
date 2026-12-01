use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{self, Command},
};

const BINARY: &str = env!("CARGO_BIN_EXE_chromectl");
const HOST: &str = "dev.dstoc.chromectl";

struct Sandbox(PathBuf);

impl Sandbox {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("chromectl-install-{}-{name}", process::id()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn install(&self) -> Command {
        let mut cmd = Command::new(BINARY);
        cmd.arg("install").env_clear().env("HOME", &self.0);
        cmd
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[test]
fn registration_allows_only_the_origin_derived_from_the_installed_public_key() {
    let sandbox = Sandbox::new("origin");
    let output = sandbox.install().output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stderr.is_empty());
    let extension = sandbox.0.join(".local/share/chromectl/extension");
    let instructions = String::from_utf8(output.stdout).unwrap();
    assert!(instructions.contains("Load unpacked"));
    assert!(instructions.contains(extension.to_str().unwrap()));
    let manifest_file = extension.join("manifest.json");
    let manifest = read_json(&manifest_file);
    assert_eq!(manifest["manifest_version"], 3);
    assert_eq!(manifest["version_name"], env!("CARGO_PKG_VERSION"));
    if env!("CARGO_PKG_VERSION") == "0.1.1" {
        assert_eq!(manifest["version"], "0.1.1.1");
    }
    assert!(
        manifest["version"]
            .as_str()
            .unwrap()
            .split('.')
            .map(|n| n.parse::<u16>().unwrap())
            .any(|n| n != 0)
    );
    assert_eq!(manifest["permissions"], json!(["nativeMessaging", "tabs"]));
    assert_eq!(manifest["optional_permissions"], json!(["sessions"]));
    assert_eq!(manifest["action"]["default_popup"], "permissions.html");
    for extra in [
        "host_permissions",
        "optional_host_permissions",
        "content_scripts",
    ] {
        assert!(manifest.get(extra).is_none(), "unexpected {extra}");
    }
    let worker = extension.join(manifest["background"]["service_worker"].as_str().unwrap());
    assert_eq!(
        fs::read(worker).unwrap(),
        include_bytes!("../extension/worker.js")
    );

    let key_check = Command::new("node")
        .args([
            "-e",
            r#"
        const { readFileSync } = require('node:fs');
        const { createHash, createPublicKey } = require('node:crypto');
        const manifest = JSON.parse(readFileSync(process.argv[1], 'utf8'));
        const der = Buffer.from(manifest.key, 'base64');
        const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
        if (key.asymmetricKeyType !== 'rsa') process.exit(1);
        const hex = createHash('sha256').update(der).digest('hex').slice(0, 32);
        process.stdout.write(hex.replace(/./g, nibble => 'abcdefghijklmnop'[parseInt(nibble, 16)]));
    "#,
        ])
        .arg(&manifest_file)
        .output()
        .unwrap();
    assert!(
        key_check.status.success(),
        "{}",
        String::from_utf8_lossy(&key_check.stderr)
    );
    let id = String::from_utf8(key_check.stdout).unwrap();
    let host = sandbox
        .0
        .join(".config/google-chrome/NativeMessagingHosts")
        .join(format!("{HOST}.json"));
    let registration = read_json(&host);
    assert_eq!(registration["name"], HOST);
    assert_eq!(registration["type"], "stdio");
    assert_eq!(
        registration["path"],
        fs::canonicalize(BINARY).unwrap().to_str().unwrap()
    );
    assert_eq!(
        registration["allowed_origins"],
        json!([format!("chrome-extension://{id}/")])
    );
    for dir in [extension.as_path(), host.parent().unwrap()] {
        assert_eq!(fs::metadata(dir).unwrap().permissions().mode() & 0o077, 0);
    }
}

#[test]
fn reinstall_refreshes_the_same_payload_and_uses_the_selected_chrome_directory() {
    let sandbox = Sandbox::new("xdg");
    let data = sandbox.0.join("xdg-data");
    let profile = sandbox.0.join("disposable chrome");
    let mut install = sandbox.install();
    install
        .env("XDG_DATA_HOME", &data)
        .env("CHROME_CONFIG_HOME", sandbox.0.join("unused"))
        .env("CHROME_USER_DATA_DIR", &profile);
    assert!(install.output().unwrap().status.success());
    let extension = data.join("chromectl/extension");
    let original = fs::read(extension.join("manifest.json")).unwrap();
    for name in [
        "worker.js",
        "permissions.html",
        "permissions.js",
        "consent.js",
    ] {
        fs::write(extension.join(name), "old file").unwrap();
    }
    assert!(install.output().unwrap().status.success());
    assert_eq!(
        fs::read(extension.join("worker.js")).unwrap(),
        include_bytes!("../extension/worker.js")
    );
    assert_eq!(fs::read(extension.join("manifest.json")).unwrap(), original);
    assert_eq!(
        fs::read(extension.join("permissions.html")).unwrap(),
        include_bytes!("../extension/permissions.html")
    );
    assert_eq!(
        fs::read(extension.join("permissions.js")).unwrap(),
        include_bytes!("../extension/permissions.js")
    );
    assert_eq!(
        fs::read(extension.join("consent.js")).unwrap(),
        include_bytes!("../extension/consent.js")
    );
    assert_eq!(fs::read_dir(&extension).unwrap().count(), 5);
    assert!(
        profile
            .join(format!("NativeMessagingHosts/{HOST}.json"))
            .is_file()
    );
    assert!(!sandbox.0.join("unused").exists());
    assert!(!sandbox.0.join(".config").exists());
}

#[test]
fn install_refuses_a_shared_writable_extension_directory_before_registration() {
    let sandbox = Sandbox::new("shared");
    let extension = sandbox.0.join(".local/share/chromectl/extension");
    fs::create_dir_all(&extension).unwrap();
    fs::set_permissions(&extension, fs::Permissions::from_mode(0o777)).unwrap();
    let output = sandbox.install().output().unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(fs::read_dir(&extension).unwrap().next().is_none());
    assert!(!sandbox.0.join(".config").exists());
}
