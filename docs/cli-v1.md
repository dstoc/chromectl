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

The [v1 fixtures](../fixtures/v1) contain the CLI help text and example JSON captured with disposable inputs. Consumers can import the specimens directly into their tests.
