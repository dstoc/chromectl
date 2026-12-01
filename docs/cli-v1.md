# CLI contract, schema version 1

Run `chromectl status --json` to discover live profile connections. An empty `profiles` array with exit 0 means that no profiles are connected. Each profile has a `profile_id` and a nullable `profile_label`. The ID identifies the current connection. It changes on reconnect. The extension does not persist a profile identifier or read Chrome's profile directories.

Run `chromectl tabs --json` for one snapshot of all connected profiles. To select a profile, run `chromectl --profile PROFILE_ID tabs --json`. A successful response contains `schema_version`, `tabs`, and `warnings`. Each tab has these fields.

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

## List and restore recently closed entries

Use `chromectl recent --json` for a snapshot across connected profiles or `chromectl --profile PROFILE_ID recent --json` for one profile. Profiles that have granted the optional `sessions` permission can return up to 25 top-level entries each. A window contributes one row, even when it contains several tabs. Entries are ordered by descending `last_modified_s`.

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
