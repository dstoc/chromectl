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

## Development

Run `scripts/all-checks.sh` with the pinned Rust toolchain and Node.js. The default checks use synthetic data and temporary directories. The installer and native handshake are available in this slice. Tab listing and focus are planned for the next slices.

See the [proposal](docs/proposal.md), [manifesto](manifesto.md), and [contributor guidelines](AGENTS.md).

The Chrome native messaging CI job separately starts Chrome for Testing with a disposable profile. To run the same check on Linux, use `python3 scripts/live-native.py /absolute/path/to/chromectl /absolute/path/to/chrome-for-testing`. The browser must permit unpacked extensions.
