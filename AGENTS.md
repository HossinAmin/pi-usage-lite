# AGENTS.md

## Project overview

`pi-usage-lite` is a single-file Pi Coding Agent extension. The extension entrypoint is `src/index.ts`; there is no runtime build step because Pi loads TypeScript through Jiti.

Keep the package lightweight. Do not add runtime dependencies unless they are essential. Development-only dependencies are allowed for validation.

`package.json` points `types` at `src/index.ts`, so the shipped source doubles as the package's TypeScript types. Keep the default export typed with `ExtensionAPI`.

## Package manager

Use **Bun** for dependency and script management.

```bash
bun install
bun run typecheck
bun run test
bun pm pack --dry-run
```

CI and the release workflow pin Bun 1.3.14. If your local Bun is newer, run Bun commands that change dependencies with Bun 1.3.14 (for example `mise exec bun@1.3.14 -- bun ...`) so `bun.lock` stays compatible with `bun install --frozen-lockfile` in CI.

Do not commit npm artifacts such as `package-lock.json`. The Bun lockfile is `bun.lock`.

## Git workflow

- Develop on `dev` or a feature branch created from `dev`.
- Do not commit directly on `main`.
- Do not commit or push without explicit user approval.
- Use prefixed commit messages:
  - `feat:` for user-facing features
  - `fix:` for bug fixes
  - `chore:` for maintenance
  - `docs:` for documentation-only changes
  - `test:` for test-only changes
  - `ci:` for workflow/CI changes
  - `refactor:` for behavior-preserving code changes
- Before opening a pull request into `main`, bump `package.json` to a new semver version:

```bash
bun pm pkg set version=<next-version>
```

Merging into `main` triggers the release workflow, which typechecks the extension, publishes it to npm through trusted publishing, and creates the matching `v<version>` tag and GitHub Release.

## Provider conventions

- Keep synchronization provider- and model-agnostic. Register new providers in `USAGE_PROVIDERS` and cover them in `tests/shared.test.ts`. Use the common store, request coordination, timer, and commands rather than adding provider-specific caches or polling loops.
- Render usage with `setWidget(..., { placement: "belowEditor" })` so it gets a dedicated row without replacing Pi's footer. Do not use `setStatus()`, which Pi combines with other extension statuses on one footer row.
- Quota-window providers use the shared format: label, progress bar, used percentage, reset countdown.
- Kimi must use progress bars like Codex and Claude, not `used/limit` text.
- OpenCode Zen is credit-based, not quota-based. Keep Zen numeric-only and do not use a progress bar for it.

## Tests

- Tests live in `tests/` and run with `bun test`. Keep the plural directory name.
- Test behavior through the extension's default export with the fakes in `tests/harness.ts`. Do not export internals from `src/index.ts` just to test them.
- `tests/setup.ts` is preloaded through `bunfig.toml`. It points `PI_CODING_AGENT_DIR` and `CLAUDE_CONFIG_DIR` at a temporary directory and blocks real network access. Never weaken this: the Claude token-refresh path writes credential files.
- Every bug fix should come with a regression test that fails without the fix.

## Security rules

- Never commit API keys, OAuth tokens, cookies, workspace IDs, or credential files.
- `usage-zen.json`, `.env*`, and credential files must remain ignored.
- Do not log or persist provider credentials.
- Review network requests carefully before adding a provider.

## Validation checklist

Before asking for commit approval, run:

```bash
bun run typecheck
bun run test
bun pm pack --dry-run
git diff --check
git status --short --branch
```

Report the proposed commit message and wait for approval before committing or pushing.
