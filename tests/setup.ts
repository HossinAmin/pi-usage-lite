/**
 * Preloaded before every test file (see bunfig.toml).
 *
 * The extension reads and writes real credential files (Claude Code OAuth
 * credentials, the OpenCode Zen dashboard config). Point every lookup at a
 * throwaway directory and block real network access, so a test can never
 * touch a developer's accounts.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), "pi-usage-lite-test-"));

export const AGENT_DIR = join(sandbox, "agent");
export const CLAUDE_CONFIG_DIR = join(sandbox, "claude");

process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
process.env.CLAUDE_CONFIG_DIR = CLAUDE_CONFIG_DIR;
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
delete process.env.OPENCODE_ZEN_WORKSPACE_ID;
delete process.env.OPENCODE_ZEN_AUTH_COOKIE;

export const blockedFetch = (async (input: string | URL | Request): Promise<Response> => {
	const url = input instanceof Request ? input.url : String(input);
	throw new Error(`Unexpected network request in tests: ${url}`);
}) as typeof fetch;

globalThis.fetch = blockedFetch;

process.on("exit", () => {
	rmSync(sandbox, { recursive: true, force: true });
});
