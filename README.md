# chromectl

chromectl connects a local command to Chrome through a Manifest V3 extension. Chrome starts the same executable as a native messaging host for each profile that loads the extension.

## Install on Linux

Build the executable and keep it at a stable path. Run these commands from the repository.

```sh
cargo install --locked --path .
chromectl install
```

In each participating profile, open `chrome://extensions`, enable Developer mode, and choose **Load unpacked**. Select the directory printed by the installer. To update, repeat the two commands and reload the extension in each profile.

The installer embeds the matching extension in the executable. It writes the extension to `$XDG_DATA_HOME/chromectl/extension` (default `~/.local/share/chromectl/extension`). It registers the current executable at its absolute path in Chrome's per-user `NativeMessagingHosts/dev.dstoc.chromectl.json`. By default, the Chrome user data directory is `~/.config/google-chrome`. If you start Chrome with a custom user data directory, set `CHROME_USER_DATA_DIR` to the same absolute path when you run the installer.

The installer checks that you own the `chromectl`, `extension`, and `NativeMessagingHosts` directories and that their group and other write bits are clear. When choosing custom paths, check every parent directory, including any symlink targets and their parents. Only trusted accounts should be able to modify the installed files or the registered executable, or replace any directory along those paths.

The host registration allows only `chrome-extension://fbebcdbjhhaapckapokefcbliemflipo/`. The public key in the extension manifest keeps this ID stable. Anyone can copy this public key. The integrity of an unpacked extension depends on who can modify its files. The extension requires `nativeMessaging` and `tabs` for live commands.

## Query connected profiles

After upgrading the CLI, run `chromectl status` to check the running connections. If a profile still uses an older version, run `chromectl install`. Then open `chrome://extensions` and choose **Reload** on the chromectl card in each participating profile. Installing the files alone leaves an existing connection running.

```sh
chromectl status --json
chromectl tabs --json
chromectl --profile PROFILE_ID tabs --json
chromectl focus TAB_REF
```

For `focus`, pass the complete `tab_ref` from a live listing. The command reports tab activation and Chrome's response to the window-focus request separately.

Use `chromectl windows --json` to observe normal Chrome windows without reading their tabs. A desktop client can request `chromectl focus TAB_REF --window-receipt --json` to identify the window that contained the tab when Chrome activated it.

Use the profile ID printed by `status`. Each profile connection gets a new ID when Chrome reconnects. The native host listens on a per-connection Unix socket in `$XDG_RUNTIME_DIR/chromectl`. Both directories must be owned by the user with mode `0700`. The host restricts its socket to mode `0600` and exits when Chrome disconnects.

The [v1 CLI contract](docs/cli-v1.md) includes response formats, exit codes, and executable specimens for consumers.

## Recently closed tabs and windows

Recently closed access is off by default in each profile. Existing live commands work with it off. To enable it, open the **chromectl** extension from Chrome’s extensions menu in the profile you want to use. Read the disclosure and choose **Enable recently closed tabs and windows**. The extension asks Chrome to grant the optional `sessions` permission. Chrome describes it as “Read your browsing history on all your signed-in devices.” Chrome may grant this permission without a second dialog. The extension has separate controls for local recently closed entries and tabs from other devices.

```sh
chromectl recent --json
chromectl --profile PROFILE_ID recent --json
chromectl restore SESSION_REF
```

Pass the complete `session_ref` from a recent listing. A window row restores the whole window. To revoke access in a profile, open the same extension control and choose **Disable recently closed tabs and windows**. Revocation invalidates references issued by that profile. Installing or reloading this update does not request access.

## Tabs from synced devices

Synced access starts off, including in profiles that already use Recently Closed. Open chromectl’s extension control in the local Chrome profile whose synced tabs you want to read. Enable synced tabs for that profile. The two controls share Chrome’s optional `sessions` permission. Turning off either feature invalidates its references. Removing the permission in Chrome turns both features off.

```sh
chromectl synced-tabs --json
chromectl --profile PROFILE_ID synced-tabs --json
chromectl open-synced SYNCED_TAB_REF --json
```

The listing includes eligible HTTP and HTTPS tabs that Chrome makes available from synced devices. Signed-out profiles or profiles without available synced tabs can return an empty list. Opening an entry creates a new tab in the local profile that supplied it.

## Development

Run `scripts/all-checks.sh` with the pinned Rust toolchain and Node.js. The default checks use synthetic data and temporary directories. The routing tests start real host and CLI processes with synthetic native messages.

See the [proposal](docs/proposal.md), [manifesto](manifesto.md), and [contributor guidelines](AGENTS.md).

The Chrome native messaging CI job starts Chrome for Testing with disposable profiles on a virtual X display. To run the live checks on Linux, supply paths to the built CLI and a browser that permits unpacked extensions. The sessions check also needs `xdotool`, `xclip`, AT-SPI and a Python interpreter with `pyatspi`.

```sh
xvfb-run -a python3 scripts/live-native.py /path/to/chromectl /path/to/chrome-for-testing
dbus-run-session -- xvfb-run -a /usr/bin/python3 scripts/live-sessions.py /path/to/chromectl /path/to/chrome-for-testing
```
