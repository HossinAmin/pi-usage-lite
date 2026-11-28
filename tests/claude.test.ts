import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	CLAUDE_CONFIG_DIR,
	DAY,
	HOUR,
	MINUTE,
	NOW,
	advanceTo,
	createContext,
	inFuture,
	json,
	loadExtension,
	mockFetch,
	requestsTo,
	useTestEnvironment,
} from "./harness.ts";

useTestEnvironment();

const CLAUDE_USAGE = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_TOKEN = "https://platform.claude.com/v1/oauth/token";
const CREDENTIALS = join(CLAUDE_CONFIG_DIR, ".credentials.json");

function claudeContext() {
	return createContext({ provider: "claude-bridge", model: "claude-sonnet-4-5" });
}

function usageWindows() {
	return json({ five_hour: { utilization: 23, resets_at: inFuture(2 * HOUR + 14 * MINUTE) } });
}

async function writeCredentials(expiresAt: number): Promise<void> {
	const credentials = {
		claudeAiOauth: {
			accessToken: "old-access",
			refreshToken: "old-refresh",
			expiresAt,
			scopes: ["user:inference", "user:profile"],
		},
	};
	await writeFile(CREDENTIALS, JSON.stringify(credentials), { mode: 0o600 });
}

async function readCredentials() {
	return JSON.parse(await readFile(CREDENTIALS, "utf8"));
}

describe("Claude Code Bridge", () => {
	test("renders plan windows and extra usage", async () => {
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "env-token";
		const requests = mockFetch({
			[CLAUDE_USAGE]: () =>
				json({
					five_hour: { utilization: 23, resets_at: inFuture(2 * HOUR + 14 * MINUTE) },
					seven_day: { utilization: 12, resets_at: inFuture(4 * DAY + 3 * HOUR) },
					seven_day_opus: null,
					seven_day_sonnet: { utilization: 64, resets_at: null },
					extra_usage: { is_enabled: true, used_credits: 12.5, monthly_limit: 50, currency: "USD" },
				}),
		});
		const extension = await loadExtension();
		const pi = claudeContext();

		await extension.emit("model_select", pi.ctx);

		expect(pi.row).toBe(
			"claude claude-sonnet-4-5 · 5h [██░░░░░░] 23% ↻2h14m · wk [█░░░░░░░] 12% ↻4d3h · sonnet [█████░░░] 64% ↻? · extra 12.50/50.00 USD",
		);
		expect(requests[0]?.headers.get("authorization")).toBe("Bearer env-token");
		expect(requests[0]?.headers.get("anthropic-beta")).toBe("oauth-2025-04-20");
	});

	test("shows extra usage as enabled when amounts are missing", async () => {
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "env-token";
		mockFetch({ [CLAUDE_USAGE]: () => json({ extra_usage: { is_enabled: true, used_credits: null } }) });
		const extension = await loadExtension();
		const pi = claudeContext();

		await extension.emit("model_select", pi.ctx);

		expect(pi.row).toBe("claude claude-sonnet-4-5 · extra enabled");
	});

	test("reuses a valid stored token and caches usage for five minutes", async () => {
		await writeCredentials(NOW.getTime() + HOUR);
		const requests = mockFetch({ [CLAUDE_USAGE]: usageWindows });
		const extension = await loadExtension();
		const pi = claudeContext();

		await extension.emit("model_select", pi.ctx);
		expect(pi.row).toBe("claude claude-sonnet-4-5 · 5h [██░░░░░░] 23% ↻2h14m");
		expect(requests[0]?.headers.get("authorization")).toBe("Bearer old-access");

		advanceTo(4 * MINUTE);
		await extension.emit("agent_settled", pi.ctx);
		expect(requestsTo(requests, CLAUDE_USAGE)).toHaveLength(1);

		advanceTo(6 * MINUTE);
		await extension.emit("agent_settled", pi.ctx);
		expect(requestsTo(requests, CLAUDE_USAGE)).toHaveLength(2);
		expect(requestsTo(requests, CLAUDE_TOKEN)).toHaveLength(0);
	});

	test("renews an expired token and persists the rotated credentials", async () => {
		await writeCredentials(NOW.getTime() - 1_000);
		const requests = mockFetch({
			[CLAUDE_TOKEN]: () => json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 28_800 }),
			[CLAUDE_USAGE]: usageWindows,
		});
		const extension = await loadExtension();
		const pi = claudeContext();

		await extension.emit("model_select", pi.ctx);

		expect(pi.row).toBe("claude claude-sonnet-4-5 · 5h [██░░░░░░] 23% ↻2h14m");

		const [tokenRequest] = requestsTo(requests, CLAUDE_TOKEN);
		expect(tokenRequest?.method).toBe("POST");
		expect(await tokenRequest?.json()).toEqual({
			grant_type: "refresh_token",
			refresh_token: "old-refresh",
			client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
			scope: "user:inference user:profile",
		});
		expect(requestsTo(requests, CLAUDE_USAGE)[0]?.headers.get("authorization")).toBe("Bearer new-access");

		expect(await readCredentials()).toEqual({
			claudeAiOauth: {
				accessToken: "new-access",
				refreshToken: "new-refresh",
				expiresAt: NOW.getTime() + 28_800_000,
				scopes: ["user:inference", "user:profile"],
			},
		});
	});

	test("leaves credentials untouched when renewal fails", async () => {
		await writeCredentials(NOW.getTime() - 1_000);
		const before = await readCredentials();
		const requests = mockFetch({
			[CLAUDE_TOKEN]: () => json({ error: "invalid_grant" }, { status: 400 }),
			[CLAUDE_USAGE]: usageWindows,
		});
		const extension = await loadExtension();
		const pi = claudeContext();

		await extension.emit("model_select", pi.ctx);

		expect(pi.row).toBe("claude claude-sonnet-4-5 · usage n/a");
		expect(requestsTo(requests, CLAUDE_USAGE)).toHaveLength(0);
		expect(await readCredentials()).toEqual(before);
	});
});
