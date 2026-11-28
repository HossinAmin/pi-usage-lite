import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { DAY, HOUR, MINUTE, NOW, createContext, json, loadExtension, mockFetch, useTestEnvironment } from "./harness.ts";

useTestEnvironment();

const CODEX_USAGE = "https://chatgpt.com/backend-api/wham/usage";

/** An unsigned JWT shaped like ChatGPT's access token. */
function codexToken(accountId?: string): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const claims = accountId ? { "https://api.openai.com/auth": { chatgpt_account_id: accountId } } : {};
	return `${encode({ alg: "none" })}.${encode(claims)}.sig`;
}

function codexContext(token = codexToken("acct_123")) {
	return createContext({ provider: "openai-codex", model: "gpt-5.5", auth: { "openai-codex": { apiKey: token } } });
}

describe("OpenAI Codex", () => {
	test("renders the primary and secondary rate-limit windows", async () => {
		const token = codexToken("acct_123");
		const requests = mockFetch({
			[CODEX_USAGE]: () =>
				json({
					rate_limit: {
						primary_window: {
							used_percent: 23.4,
							limit_window_seconds: 5 * 60 * 60,
							reset_after_seconds: (2 * HOUR + 14 * MINUTE) / 1000,
						},
						secondary_window: {
							used_percent: 61.6,
							limit_window_seconds: 7 * 24 * 60 * 60,
							reset_at: (NOW.getTime() + 4 * DAY + 3 * HOUR) / 1000,
						},
					},
				}),
		});
		const extension = await loadExtension();
		const pi = codexContext(token);

		await extension.emit("model_select", pi.ctx);

		expect(pi.row).toBe("codex gpt-5.5 · 5h [██░░░░░░] 23% ↻2h14m · wk [█████░░░] 62% ↻4d3h");
		expect(requests[0]?.headers.get("authorization")).toBe(`Bearer ${token}`);
		expect(requests[0]?.headers.get("chatgpt-account-id")).toBe("acct_123");
	});

	test("labels daily and unknown windows and handles missing reset times", async () => {
		mockFetch({
			[CODEX_USAGE]: () =>
				json({
					rate_limit: {
						primary_window: { used_percent: 0, limit_window_seconds: 24 * 60 * 60, reset_after_seconds: 0 },
						secondary_window: { used_percent: 100 },
					},
				}),
		});
		const extension = await loadExtension();
		const pi = codexContext();

		await extension.emit("model_select", pi.ctx);

		expect(pi.row).toBe("codex gpt-5.5 · day [░░░░░░░░] 0% ↻now · limit [████████] 100% ↻?");
	});

	test("skips the request when the token has no ChatGPT account id", async () => {
		const requests = mockFetch({});
		const extension = await loadExtension();
		const pi = codexContext(codexToken());

		await extension.emit("model_select", pi.ctx);

		expect(pi.row).toBe("codex gpt-5.5 · usage n/a");
		expect(requests).toHaveLength(0);
	});
});
