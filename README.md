# pi-usage-lite

[![npm version](https://img.shields.io/npm/v/pi-usage-lite)](https://www.npmjs.com/package/pi-usage-lite)
[![npm downloads](https://img.shields.io/npm/d18m/pi-usage-lite)](https://www.npmjs.com/package/pi-usage-lite)
[![CI](https://github.com/HossinAmin/pi-usage-lite/actions/workflows/ci.yml/badge.svg)](https://github.com/HossinAmin/pi-usage-lite/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/npm/l/pi-usage-lite)](./LICENSE)

A minimal, dependency-free [Pi Coding Agent](https://pi.dev) extension that keeps selected provider usage and quota information visible in a dedicated row below the editor.

```text
claude claude-sonnet-4-5 · 5h [██░░░░░░] 23% ↻2h14m · wk [█░░░░░░░] 12% ↻4d3h
```

The extension is intentionally small: one TypeScript file, no runtime package dependencies, automatic display refreshes, and two commands.

**Packages:** [Pi package](https://pi.dev/packages/pi-usage-lite) · [npm package](https://www.npmjs.com/package/pi-usage-lite)

## Install

Install the latest release from npm using Pi:

```bash
pi install npm:pi-usage-lite
```

Then restart Pi or run:

```text
/reload
```

To pin a specific version, use an exact npm version:

```bash
pi install npm:pi-usage-lite@1.1.0
```

## Features

- Shows usage in its own row below Pi's editor for the active model provider, keeping it separate from other extensions' footer statuses without replacing Pi's footer.
- Shares usage across Pi sessions for all supported providers. Different models on the same plan share the numbers, but each row keeps its own model name.
- Updates the row on startup, model changes, and after agent runs. A single timer per session checks for updates every five seconds.
- Keeps the last known values visible when a later refresh fails, for up to five hours.
- Provides `/usage` to request new numbers for the active provider right away.
- Provides `/usage-all` to show usage for every supported provider currently connected to Pi.

## Supported providers

| Provider | Information shown |
| --- | --- |
| Kimi for Coding | Five-hour and weekly plan windows |
| OpenAI Codex | Available rate-limit windows and reset times |
| Claude Code Bridge | Five-hour, weekly, Opus, Sonnet, and extra-usage information when available |
| OpenCode Zen | Numeric credit balance and spending information |

The row shows the active model's provider. Example rows for each provider:

```text
kimi kimi-k2 · 5h [███░░░░░] 42% ↻2h30m · wk [█░░░░░░░] 10% ↻3d0h
codex gpt-5.5 · 5h [██░░░░░░] 23% ↻2h14m · wk [█████░░░] 62% ↻4d3h
claude claude-sonnet-4-5 · 5h [██░░░░░░] 23% ↻2h14m · wk [█░░░░░░░] 12% ↻4d3h · extra 12.50/50.00 USD
zen grok-code · 75.00/100.00 credits · 25% used
```

Quota-window providers use the same display style: window label, usage bar, used percentage, and time until the window resets (`↻`). OpenCode Zen remains numeric because it is credit-based rather than quota-based.

Provider data is shown only when Pi has compatible credentials configured.

## Multiple sessions

Sessions using the same Pi agent directory share one `usage-cache.json` file. Readings are kept separate by provider and account, not by model. When usage is due, one session requests it and the others pick up the result on their next five-second check. Kimi, Codex and Zen refresh about once a minute; Claude refreshes about every two minutes.

For Claude, every five-second check also reads the local login, so login changes show up right away. For Kimi, Codex and Zen, resolving the login through Pi can run a key command or renew a token. Most of their checks therefore read only the shared file, and an idle session looks up the login only when usage is due, or every two minutes to notice a login change. Failed lookups are retried after 1, 2, 4, 8, then 15 minutes. Commands and model changes always check the login right away, as do finished agent runs unless a refresh is already in progress.

Different accounts can fetch in parallel. Codex readings are also separated by workspace member. They survive token renewal only if the token contains a stable member ID; without one, each new token counts as a new login. Kimi OAuth and Claude logins come without a reliable account ID, so a token renewed outside this extension always counts as a new login. In these cases the previous numbers and any rate-limit pause are not carried over, rather than risk showing another account's usage. A short write lock protects the file while each session merges its update. If the agent directory is unwritable, sessions can still use their own in-memory readings.

The cache is limited to 256 KiB, with no account limit. If an update would exceed that size, the least recently checked accounts are removed first. A single reading too large to fit stays local. If the file is already oversized, Pi skips it and rebuilds it on the next write.

## Commands

### `/usage`

Requests fresh usage for the active provider, bypassing the usual interval. If another session is already fetching the same account, the command waits for that result instead of duplicating the request, for up to 45 seconds if that session is known to be running and 15 seconds otherwise. It reports failures without adding anything to the row.

### `/usage-all`

Shows connected plans in a notification, using the shared readings and refreshing those that are due. Providers whose last request failed are omitted. The active provider's row is updated too, or cleared to `usage n/a` if you have signed out.

## OpenCode Zen dashboard fallback

The extension first tries OpenCode's official credits API using Pi's configured `opencode` provider credentials. Credit information is displayed numerically, without a quota bar.

If that API is unavailable or rate limited, it can use an optional dashboard configuration. During a rate limit, only the dashboard is contacted until the pause ends. Create this file only if you need the fallback:

```text
~/.pi/agent/usage-zen.json
```

Example shape:

```json
{
  "workspaceId": "your-workspace-id",
  "authCookie": "your-open-code-auth-cookie"
}
```

The `authCookie` is a sensitive credential. Keep the file private:

```bash
chmod 600 ~/.pi/agent/usage-zen.json
```

Do not commit this file. It is listed in this repository's `.gitignore` in case it is accidentally copied into a checkout.

You can also provide the fallback configuration through environment variables:

```bash
export OPENCODE_ZEN_WORKSPACE_ID="your-workspace-id"
export OPENCODE_ZEN_AUTH_COOKIE="your-open-code-auth-cookie"
```

## Security and privacy

- This repository does not contain provider API keys, OAuth tokens, cookies, or workspace credentials.
- At runtime, the extension reads credentials from Pi's provider authentication, supported environment variables, Claude Code's OAuth configuration, or the optional local configuration files described above.
- Credentials are used only to request usage information from their corresponding provider endpoints.
- An expired Claude login is renewed in Claude Code's credential file, keeping its other contents. If that directory is read-only, the login is used until it expires but never renewed.
- The shared file (`~/.pi/agent/usage-cache.json` by default) contains display values, reset times, refresh metadata and opaque account fingerprints. It does not store credentials, raw account IDs or full API responses. It is created with mode `0600`.
- Like every Pi extension, this extension runs with your operating-system user permissions. Review the source before installing it.
- The OpenCode dashboard fallback relies on web-session cookies and undocumented page/server behavior. It is more fragile than the official credits API and may stop working after an OpenCode deployment.

## Compatibility notes

- The extension registers `/usage`. Do not load it alongside another extension that registers the same command.
- Usage endpoints and response formats are provider-controlled, and some are undocumented. They may change without notice.
- After a rate limit (HTTP 429), automatic requests for that account pause across sessions for 5, 10, then 15 minutes, or longer if the server asks. Other accounts are unaffected. `/usage` still tries right away, but a failed manual request does not shorten the pause. The same pauses apply when renewing a Claude login is rate limited; if the renewal is rejected, retries wait 15 minutes or until you sign in again.
- The extension uses Pi's widget API below the editor and does not replace Pi's built-in footer renderer.
- This project is not affiliated with Pi, OpenAI, Anthropic, Moonshot AI, Kimi, or OpenCode.

## Development

The extension source is [`src/index.ts`](./src/index.ts).

To add a provider, register a `UsageProvider` in `USAGE_PROVIDERS`. Its `connect` method resolves the login and returns identity inputs plus a `fetch` function. Use `usageRequest` for HTTP and return only quota windows (with absolute reset times) or display text for credits. The common layer handles account fingerprinting, storage, locks, retries, timers and both commands. Override `refreshMs` only if the provider needs a different interval, and set `cheapConnect` only if `connect` does nothing but read local files or variables. Use an account ID as the identity only if the login itself contains one; otherwise use the credential. Add the provider to the shared behavior tests in [`tests/shared.test.ts`](./tests/shared.test.ts).

Useful local commands:

```bash
# Install development dependencies
bun install

# Typecheck the extension and tests
bun run typecheck

# Run the tests
bun run test

# Try the package locally
pi -e .

# Inspect the extension source
${EDITOR:-nano} src/index.ts
```

There is no build step for users; Pi loads the TypeScript source through Jiti. Development dependencies are used only for local typechecking, tests, and release validation.

The tests in [`tests/`](./tests) load the extension into a fake Pi session with mocked provider responses. They run sandboxed: credential and config paths point at a temporary directory, and real network requests are blocked.

## License

[MIT](./LICENSE)
