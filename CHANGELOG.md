# Changelog

All notable changes to pi-usage-lite are documented here. This project follows [Semantic Versioning](https://semver.org/).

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
