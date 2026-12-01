# chromectl contributor guidelines

- Read `manifesto.md` and `docs/proposal.md` before substantial changes. Keep Chrome API calls in the extension, transport and profile routing in Rust, and compositor-specific fallback in Cue or an adapter. Pin the Rust toolchain and commit `Cargo.lock`.

- Use Conventional Commits for commit subjects and PR titles. Run `scripts/all-checks.sh` before opening or updating a PR. Update CLI examples, JSON fixtures and the protocol version as appropriate when the observable contract changes.

- Test native message framing, oversized or truncated input, reconnects, two-profile routing, stale references and deadlines using local fixtures. Test CLI JSON and stderr separately. Default tests must not read a real browser profile, tab list or history.

- Use disposable Chrome profiles and synthetic tabs for live integration tests. Verify install, discover/list, focus, disconnect and restart. Check tab activation separately from actual keyboard focus under River/Stile. Never use somebody’s everyday browsing session in tests.

- Review every change to extension permissions or local socket access explicitly. No content scripts, debugger permission, arbitrary command execution, native messages to other extension IDs, or logging tab URLs.
