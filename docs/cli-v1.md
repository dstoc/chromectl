# CLI contract, schema version 1

Run `chromectl --help`, `chromectl -h`, or `chromectl help` to list commands. For one command, use `chromectl help focus` or `chromectl focus --help`. Help prints to stdout and exits 0. Subcommand options can go before or after the reference. To pass a reference that begins with a hyphen, put `--` immediately before it.

Run `chromectl status --json` to discover live profile connections. An empty `profiles` array with exit 0 means that no profiles are connected. Each profile has a `profile_id` and a nullable `profile_label`. The ID identifies the current connection. It changes on reconnect. The extension does not persist a profile identifier or read Chrome's profile directories.

Run `chromectl status` for human-readable upgrade diagnostics, or `chromectl --profile PROFILE_ID status` for one profile. A host that reports its version has already checked that the connected extension reports the same package version. When the running version is older than the CLI, status writes both versions and the profile ID to stderr. Run `chromectl install`, then choose **Reload** on the chromectl extension in each participating Chrome profile. A connection whose version cannot be verified gets a version-unavailable note. JSON commands keep their existing results, warnings and exit codes.

Run `chromectl tabs --json` for one snapshot of all connected profiles. To select a profile, run `chromectl --profile PROFILE_ID tabs --json` or `chromectl tabs --json --profile PROFILE_ID`. A successful response contains `schema_version`, `tabs`, and `warnings`. Each tab has these fields.

| Field | Value |
| --- | --- |
| `tab_ref` | Opaque string for this tab on this connection. Pass the entire value to an action. |
| `profile_id`, `profile_label` | Connection ID and display label. The label is null when unavailable. |
| `window_id`, `tab_id` | Positive numeric identifiers supplied by Chrome. |
| `title`, `url` | Strings. Chrome can supply an empty value for a new tab. |
| `active` | Whether the tab is active in its window. |
| `last_accessed_ms` | Last activation time in that window, in Unix epoch milliseconds, or null if unavailable. |

The CLI uses a two-second request budget shared across profiles and pages. A failed profile contributes a warning with `profile_id`, `code`, and `message`. Other profiles can still contribute complete results. A reachable profile with zero tabs counts as a successful response. The worker obtains a fresh Chrome tab query per snapshot. Continuation pages use that same snapshot. An individual tab larger than the native message limit or a profile snapshot over 8 MiB produces an `unavailable` error for that profile.

| Exit | JSON mode | stderr |
| --- | --- | --- |
| 0 | One result, including any per-profile warnings | Empty |
| 1 | One object with `schema_version` and `error: {code, message}` | Empty |
| 2 | Empty stdout for invalid command syntax | Usage |

Consume the error `code`. Use `message` for display. `not_connected` means there was no matching live connection. `timeout` means every selected profile missed its deadline. `unavailable` covers invalid responses, transport failures, and other failures that prevent a result. With a successful partial response, the code in each warning describes that profile's failure.

## Focus an exact tab

Run `chromectl focus TAB_REF` or `chromectl focus TAB_REF --json`. Both forms write a JSON result to stdout. Use a reference from a live tab snapshot. The CLI sends a single activation request to the connection that issued the reference. When Chrome confirms activation, the extension requests focus for the window in Chrome's response.

- `tab_activated: true` means Chrome confirmed that it activated the selected tab.
- `window_focus_requested: true` means Chrome acknowledged the focus request for that window. The Wayland compositor controls keyboard delivery.
- If Chrome confirms activation but a window request fails or times out, the CLI returns exit 0 with `window_focus_requested: false` and a `window_focus_failed` warning.
- An expired reference or a tab closed before activation returns exit 1 with `stale_target`, including when all profiles have disconnected. Refresh the snapshot to get a current reference.
- If the caller's deadline expires before a response arrives, the CLI returns exit 1 with `timeout`. Chrome may already have started the requested action. Query the current state before deciding whether to issue another action.

## Observe normal browser windows

Run `chromectl windows --json` to sample the normal Chrome windows in each connected profile. The result contains `schema_version`, `profiles` and `warnings`. Each successful profile contributes its `profile_id`, an opaque `focus_epoch`, and a `windows` array. A window has a numeric `window_id`, an opaque `window_ref`, and Chrome’s boolean `focused` flag. An empty array means the profile has no normal windows. The command requests window metadata without populating tabs.

Each window can also include `width` and `height`. These are the outer dimensions in pixels as Chrome reports them, including its window frame. chromectl emits both fields when both are integers from 1 through 65,535. Otherwise it omits both and returns the window’s identity and focus state. Older producers omit both fields. A resize alone preserves the window reference and focus epoch. [Chrome windows API](https://developer.chrome.com/docs/extensions/reference/api/windows#type-Window)

A Wayland compositor can report different dimensions because of decorations, display scaling or a resize between samples. Several windows can share a size. Use dimensions only as supporting evidence when comparing windows. The [window size fixture](../fixtures/v1/windows-with-dimensions.json) includes rows with and without dimensions.

Use `window_ref` to identify the same window across observations on one connection. Closing the window or replacing the connection invalidates that identity. Within a profile connection, the worker changes the epoch for every delivered focus or window lifecycle event, including focus loss. A switch from A to B and back to A can therefore change the epoch even when both snapshots show A focused.

These observations describe events delivered to the Chrome extension. The compositor has its own event stream. A consumer learning a browser-to-desktop association needs evidence that both observations refer to the same focus interval. Matching titles, matching endpoints, or a Chrome focus-request acknowledgement cannot establish that association. Treat warnings, gaps, conflicting focus claims and changes of generation as insufficient evidence.

Use `chromectl focus TAB_REF --window-receipt --json` when the caller needs the window containing the activated tab. Focus always writes JSON, so `chromectl focus --window-receipt TAB_REF` gives the same result. The result includes the existing activation and focus-request outcomes plus `activated_window_ref`. The worker gets the window ID from Chrome’s exact tab activation reply. A caller can compare the returned reference with a previously observed window even if the tab moved after listing. A null reference means the worker could not establish the containing normal window’s lifetime. Chrome’s `window_focus_requested` result describes the window-focus request separately.

## List and restore recently closed entries

Use `chromectl recent --json` for a snapshot across connected profiles or `chromectl --profile PROFILE_ID recent --json` for one profile. Profiles with Recently Closed enabled and the optional `sessions` permission granted can return up to 25 top-level entries each. A window contributes one row, even when it contains several tabs. Entries are ordered by descending `last_modified_s`.

A successful snapshot contains `schema_version: 1`, `sessions`, and `warnings`. Each session has these fields.

| Field | Value |
| --- | --- |
| `session_ref` | Opaque reference for restoring this entry on the issuing profile connection. |
| `profile_id`, `profile_label` | Connection ID and nullable display label. |
| `kind` | `tab` or `window`. |
| `last_modified_s` | Chrome's last-modified time in Unix epoch seconds. |
| `title`, `url` | For a tab, strings when available. For a window, both are null. |
| `tab_count` | One for a single tab or the number of tabs in the closed window. |

An enabled profile with an empty recently closed list returns exit 0 with `sessions: []`. A connected profile with access off returns `permission_denied`. When at least one profile returns a valid list, the command exits 0 and reports each disabled profile in `warnings`. If every connected profile in the selection has access off, the command exits 1 with a `permission_denied` error. If none are connected, the error is `not_connected`. A profile whose response exceeds the 1 MiB native message limit returns `unavailable`. Consumers should inspect these codes before displaying an empty list.

Both `chromectl restore SESSION_REF` and `chromectl restore SESSION_REF --json` return `{"schema_version":1,"restored":true,"kind":"tab"}` or the corresponding `window` result. Success means Chrome reported a restored entry of the selected kind. Live-tab and session references have separate uses. A consumed entry, an expired connection, or an unrecognized reference returns `stale_target`. A restore directed to a connected profile with access off returns `permission_denied`. After revocation and re-enablement, obtain a new reference by listing again.

The extension checks access before sending the exact restore to Chrome. Revoking access invalidates the profile’s references immediately. A request already sent to Chrome can still complete. If Chrome confirms the restore within the deadline, the CLI reports the restored kind.

Restore has the same two-second budget as focus. A timeout after dispatch can leave the outcome unknown. Inspect the current state before issuing another restore. The CLI never retries automatically. Diagnostics omit browser titles, URLs, and Chrome's raw error messages.

The [v1 fixtures](../fixtures/v1) contain the CLI help text and example JSON captured with disposable inputs. Consumers can import the specimens directly into their tests.

## List and open synced tabs locally

Run `chromectl synced-tabs --json` to query participating profiles, or `chromectl --profile PROFILE_ID synced-tabs --json` for a specific connection. A successful response contains `schema_version: 1`, `tabs` and `warnings`. Each row contains a distinct opaque `synced_tab_ref`, the issuing `profile_id` and nullable `profile_label`, and Chrome’s `device_name`, `title`, `url` and `last_modified_s`. The timestamp is the remote window’s last modification time in Unix epoch seconds. Device names can coincide.

The extension requests up to 25 windows per device from Chrome. It includes tabs with an HTTP or HTTPS URL and excludes URLs with embedded credentials. If the inspected device, window and tab counts together exceed 65,536 or the encoded rows exceed the native message budget, that profile returns `unavailable`.

A verified upgrade from the local-only extension preserves that profile’s existing Recently Closed grant. An ordinary worker restart with missing or invalid stored preferences leaves both features off. The user must enable synced access separately in each local profile. A profile with access off returns `permission_denied`. A successful but empty Chrome result yields an empty list, including when the profile is signed out or tab sync has no available device data. Chrome does not supply a reason for that empty result. A usable partial result exits 0 and includes each failed profile in `warnings`. No matching connection yields `not_connected`.

If Chrome cannot save a revocation while the other session feature still uses the shared grant, the worker blocks the revoked feature and the extension displays a warning. Reopen the permission popup to retry before restarting Chrome.

Run `chromectl open-synced SYNCED_TAB_REF --json` to create one local tab. The producer rechecks the grant, the remote session identities and the listed HTTP(S) URL before asking Chrome to open it in the issuing local profile. Success returns `{"schema_version":1,"opened":true}`. A changed or missing selection or an expired connection returns `stale_target`. When the deadline expires after dispatch, inspect the local tabs before repeating the action.
