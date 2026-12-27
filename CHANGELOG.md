# Changelog

All notable changes to pi-usage-lite are documented here. This project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.1.0]

### Changed

- All supported providers share one private `usage-cache.json` across Pi sessions. Sessions on the same account pick up updates within about five seconds, even when using different models.
- The shared cache is capped at 256 KiB, not a fixed number of accounts. Updates evict the least recently checked accounts only when needed.
- Automatic refreshes run about once a minute per account (two minutes for Claude). Rate limits pause retries across sessions for the affected account only.
- For Kimi, Codex and Zen, the five-second check resolves the Pi login only when usage is due or every two minutes, since that can run key commands or renew tokens. Failed login lookups back off for up to 15 minutes.
- `/usage` waits up to 45 seconds for a slow request in another running session. Locks left by sessions that exited are taken over right away when that can be verified, or after a minute otherwise.

### Fixed

- `/usage-all` also updates the active provider's row, including after switching accounts or signing out.
- `/usage` bypasses saved readings, joins an in-progress request for the same account, and reports failures instead of always reporting success.
- Only one Pi session at a time renews an expired Claude login. Renewal preserves credential symlinks and unrelated changes to the file, and checks for logout or login changes before saving.
- Claude login renewals respect rate limits and `Retry-After`, and rejected renewals are no longer retried every minute.
- Claude usage works with a read-only credential directory until the login expires.
- OpenCode Zen uses the dashboard fallback while the credits API is rate limited, without contacting that API before its `Retry-After` deadline.
- Codex readings are kept separate for different members of the same workspace.
- A failed `/usage` no longer shortens an existing rate-limit cooldown.
- If Pi cannot resolve credentials after switching models, the row no longer shows the previous provider's usage.

## [1.0.0]

First stable release. The `/usage` and `/usage-all` commands, the `usage-zen.json` file, and the `OPENCODE_ZEN_*` environment variables are now covered by semantic versioning.

### Changed

- Usage now has its own row below the editor instead of sharing Pi's footer status line with other extensions.

### Fixed

- Expired Claude Code OAuth tokens are renewed before fetching usage, instead of failing until Claude Code next runs.
- The Kimi five-hour bar stays visible while the session window is briefly missing from API responses around a reset.
- `/usage-all` no longer lists providers whose usage request fails, such as an OpenCode Zen dashboard cookie that has expired.

## [0.1.1]

### Changed

- Kimi uses the same display format as Codex and Claude: window label, usage bar, used percentage, and reset countdown.
- OpenCode Zen credits are shown as numbers only, without a usage bar.

## [0.1.0]

- Initial release.
