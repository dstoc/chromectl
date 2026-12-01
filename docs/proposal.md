# chromectl — Chrome CLI and Companion Extension

*Draft specification — v0.1*

## Motivation

Provide programmatic access to a user's existing Chrome session from external desktop applications and shell commands.

The initial consumer is the [Cue command palette](https://github.com/dstoc/cue). chromectl also works on its own from the shell. Cue owns search and ranking; chromectl discovers and acts on tabs.

## Design principles

- Rust CLI and native messaging host.

- Small Manifest V3 Chrome extension.

- Machine-readable JSON interface.

- Works with existing Chrome profiles.

- No remote debugging flags.

- No listening TCP ports.

- No webpage script injection.

- Minimal permissions and dependencies.

## Architecture

Communication path:

**External application → chromectl CLI → Unix domain socket → Native messaging host → Chrome extension → Chrome APIs**

Chrome launches the native messaging host when the extension establishes a persistent connection using `chrome.runtime.connectNative("dev.dstoc.chromectl")`.

The host exposes a local Unix domain socket for CLI clients.

The CLI and native messaging host are implemented by the same Rust executable.

No separate systemd service should be necessary.

## CLI

### First usable slice

Install the local host and unpacked extension, report connection status with `chromectl status --json`, list currently open local tabs with `chromectl tabs --json`, and activate one with `chromectl focus TAB_REF`. When more than one Chrome profile is connected, list all of them by default and allow `chromectl --profile PROFILE_ID tabs --json` to select one. All other commands below are follow-up scope.

### Open tabs

- `chromectl tabs`

- `chromectl tabs --json`

- `chromectl active`

- `chromectl focus TAB_REF`

- `chromectl close TAB_ID`

- `chromectl reload TAB_ID`

### Opening tabs

- `chromectl open URL`

- `chromectl open --background URL`

- `chromectl open-or-focus URL`

### Sessions

- `chromectl recent`

- `chromectl devices`

- `chromectl restore SESSION_REF`

Recently closed windows and tabs should retain their distinct session identities.

### Additional commands

- `chromectl windows`

- `chromectl bookmarks`

- `chromectl history`

- `chromectl watch`

- `chromectl status`

- `chromectl install`

- `chromectl uninstall`

Only install, status, tab listing and focus are required for the first slice. Open and close commands and Sessions are follow-ups. Event subscriptions, history, bookmarks and unpacked-to-store distribution are not prerequisites.

## Chrome extension

The extension acts as a thin adapter around Chrome's APIs.

| Capability               | Chrome API                        |
| ------------------------ | --------------------------------- |
| Enumerate open tabs      | chrome.tabs.query                 |
| Activate tabs            | chrome.tabs.update                |
| Focus windows            | chrome.windows.update             |
| Open tabs                | chrome.tabs.create                |
| Close tabs               | chrome.tabs.remove                |
| Recently closed sessions | chrome.sessions.getRecentlyClosed |
| Synced devices           | chrome.sessions.getDevices        |
| Restore sessions         | chrome.sessions.restore           |
| History                  | chrome.history                    |
| Bookmarks                | chrome.bookmarks                  |

The first slice requires only these extension permissions:

- tabs

- nativeMessaging

For the recently closed milestone, declare `sessions` as an optional permission. The user can grant it separately in each profile. Local listing and restore work independently of synced devices. History and bookmarks stay out unless explicitly added later. Do not request broad host access, debugger, screenshots, page contents or browsing history for Cue.

## Data model

Expose typed JSON objects representing:

### Tab

- Live tab ID and the opaque `tab_ref` used for actions.

- Window ID.

- Profile or connection identifier.

- Title.

- URL.

- Favicon URL.

- Active state.

- Pinned state.

- Group ID.

- `last_accessed_ms`: last activation in its window, as epoch milliseconds, when Chrome provides it. This is a ranking hint for live tabs, not the same as a session’s last-modified time.

### Session

- Session ID.

- Title and URL, where applicable.

- Session type: tab or window.

- Last-modified timestamp.

- Device information, when applicable.

### Device

- Device name.

- Synced windows.

- Synced tabs.

The distinction between live tab IDs and restorable session IDs must be preserved.

### JSON and identity contract

`chromectl tabs --json` emits one versioned snapshot with `schema_version`, `tabs` and any per-profile `warnings`. Each item includes `tab_ref`, `profile_id`, a display label when available, `window_id`, `tab_id`, `title`, `url`, `active` and nullable `last_accessed_ms`. Use a profile-scoped opaque `tab_ref` that includes the live connection generation. Cue treats the reference as opaque and never constructs it from a numeric ID.

Use bounded request deadlines. Preserve results from reachable profiles when another profile times out. If none are connected, return a distinct `not_connected` error. For an expired or closed `tab_ref`, return `stale_target`; Cue can refresh but must not try the same numeric ID in a different connection. Keep diagnostics off stdout when returning JSON.

Synced tabs, when supported, can be opened locally. Recently closed entries can be restored through their own session references. Neither uses `focus TAB_REF` or controls another device.

## Native messaging protocol

Use Chrome's standard protocol:

- UTF-8 JSON.

- Four-byte unsigned message length.

- Native byte order.

- Bidirectional communication over stdin and stdout.

Application messages should contain:

- Protocol version.

- Request ID.

- Method.

- Parameters.

- Result or structured error.

Match each request to its response independently. Defer unsolicited tab events until an event consumer is needed.

Enforce message size limits and paginate potentially large responses.

## Unix domain socket

Use a private directory under `$XDG_RUNTIME_DIR`.

Proposed layout:

`$XDG_RUNTIME_DIR/chromectl/`

Each active Chrome connection may have its own socket.

Requirements:

- Restrict access to the current user.

- Handle stale sockets safely.

- Support multiple concurrent CLI clients.

- Detect disconnected Chrome sessions.

- Avoid indefinite blocking.

## Multiple Chrome profiles

Each Chrome profile may establish an independent native messaging connection.

The CLI should discover available connections and allow the caller to select a profile or query all connected profiles.

Live tab references bind to one connection generation; reject them on a restart or disconnect. A profile identity or label is for discovery and display, not proof that an old tab reference is still valid.

The mechanism for assigning persistent, human-readable profile identities requires investigation.

## Lifecycle

- Chrome starts the extension.

- The extension connects to the native messaging host.

- Chrome launches the Rust executable.

- The executable creates its local socket.

- CLI clients connect and submit requests.

- The extension executes requests using Chrome APIs.

- Responses are returned to the appropriate client.

- The extension reconnects following unexpected disconnection, with backoff.

- The native host exits when its Chrome connection closes.

## Events

A later subscription can cover:

- Tab created.

- Tab removed.

- Tab updated.

- Tab activated.

- Window created or removed.

- Window focus changed.

- Recently closed sessions changed.

Fetch synced remote sessions on demand. Cue v1 takes one open-tab snapshot per invocation and filters it locally; it does not need a persistent event stream.

## Installation

`chromectl install` should:

- Install or extract the companion extension.

- Register the native messaging host manifest.

- Configure the executable's absolute path.

- Provide instructions for loading the extension into Chrome.

The logical host name is `dev.dstoc.chromectl`, using reverse-DNS naming from `dstoc.dev`. Use the same identifier in the manifest’s `name`, the file name, and the extension’s connection call. This is local naming and requires no DNS record. The default Google Chrome host manifest location on Linux is:

`~/.config/google-chrome/NativeMessagingHosts/dev.dstoc.chromectl.json`

Maintain a stable extension ID across installations and updates.

Initially support unpacked extension installation without requiring Chrome Web Store distribution.

## Wayland window activation

Activating a tab and focusing its containing window are separate operations.

For `focus`, activate the identified tab through `chrome.tabs.update` and request focus for its containing window through `chrome.windows.update`. Return separate outcomes for each. A Chrome API response does not prove that the Wayland compositor delivered keyboard focus. On a partial result, do not silently retarget.

In Cue, release the palette’s exclusive keyboard focus before invoking the action. Test on two Chrome profiles and two outputs under Stile/River: select a non-active tab in the other window, verify the selected tab, then verify actual keyboard delivery to that window. If Chrome alone cannot do it reliably, keep any Stile fallback in Cue or a separate adapter, not the core CLI.

## Security

- No arbitrary JavaScript execution.

- No access to webpage contents.

- No remote network interface.

- Restrict native messaging to the companion extension ID.

- Restrict socket access to the current user.

- Validate requests and returned data.

- Avoid persistent logging of browsing history and URLs.

## Non-goals

- General browser automation.

- Replacing Chrome DevTools Protocol.

- Remotely controlling Chrome on other devices.

- Implementing a graphical command palette.

- Supporting other operating systems initially.

## Repository conventions

See [the manifesto](../manifesto.md) and [the contributor guidelines](../AGENTS.md).

### CI and releases

- Follow [Glance CI](https://github.com/dstoc/glance/blob/main/.github/workflows/ci.yml) for PR and `main` checks, pinned Rust and caching. Run one `scripts/all-checks.sh` locally and in CI: rustfmt, locked Clippy with warnings denied, locked Rust tests, and deterministic extension checks. Keep the real-Chrome/River smoke test separate until a reproducible fixture is available. No Cairo, Vulkan or screenshot-test dependencies.

- Follow [Glance Release Please](https://github.com/dstoc/glance/blob/main/.github/workflows/release-please.yml): build from the tag, package the Linux x86-64 binary and matching extension payload, upload to the draft, then publish. Keep the CLI and extension versions coupled so `chromectl install` always installs the matching extension. Decide whether the payload is embedded or included alongside the binary in the first packaging pass.

## Implementation milestones

1. Install the same Rust executable as CLI and native host, register its per-user manifest, and connect the unpacked MV3 extension. Verify connect, disconnect, and reconnect.

2. Implement versioned `status` and `tabs --json`, with at least two independently connected profiles, bounded requests and partial results.

3. Implement `focus TAB_REF`. Verify stale IDs after restart, profile isolation and actual cross-output keyboard delivery in Cue.

4. Add explicit open, close, reload and URL matching actions as needed.

5. Add opt-in listing and exact restore of recently closed local tabs and whole windows. Evaluate synced devices separately when Cue needs them.

6. Consider subscriptions and packaging improvements only after there is a client that needs them.

7. Keep history and bookmarks out unless a concrete use case justifies the extra permissions.

## Open design questions

- Confirm exact field spellings and error envelopes through CLI fixtures.

- Profile identification.

- URL matching semantics for open-or-focus.

- Extension distribution and updates.

- Whether Chrome needs separate Stile assistance for reliable Wayland window focus.

## References

- [https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)

- [https://developer.chrome.com/docs/extensions/reference/api/tabs](https://developer.chrome.com/docs/extensions/reference/api/tabs)

- [https://developer.chrome.com/docs/extensions/reference/api/sessions](https://developer.chrome.com/docs/extensions/reference/api/sessions)

- [https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle)
