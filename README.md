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

The host registration allows only `chrome-extension://fbebcdbjhhaapckapokefcbliemflipo/`. The public key in the extension manifest keeps this ID stable. Anyone can copy this public key. The integrity of an unpacked extension depends on who can modify its files. The extension requests `nativeMessaging` and `tabs`.

## Query connected profiles

```sh
chromectl status --json
chromectl tabs --json
chromectl --profile PROFILE_ID tabs --json
chromectl focus TAB_REF
```

For `focus`, pass the complete `tab_ref` from a live listing. The command reports tab activation and Chrome's response to the window-focus request separately.

Use the profile ID printed by `status`. Each profile connection gets a new ID when Chrome reconnects. The native host listens on a per-connection Unix socket in `$XDG_RUNTIME_DIR/chromectl`. Both directories must be owned by the user with mode `0700`. The host restricts its socket to mode `0600` and exits when Chrome disconnects.

The [v1 CLI contract](docs/cli-v1.md) includes response formats, exit codes, and executable specimens for consumers.

## Development

Run `scripts/all-checks.sh` with the pinned Rust toolchain and Node.js. The default checks use synthetic data and temporary directories. The routing tests start real host and CLI processes with synthetic native messages.

See the [proposal](docs/proposal.md), [manifesto](manifesto.md), and [contributor guidelines](AGENTS.md).

The Chrome native messaging CI job separately starts Chrome for Testing with two disposable profiles on a virtual X display. To run the same check on Linux, use `xvfb-run -a python3 scripts/live-native.py /absolute/path/to/chromectl /absolute/path/to/chrome-for-testing`. The browser must permit unpacked extensions.
