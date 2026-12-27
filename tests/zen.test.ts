import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	AGENT_DIR,
	MINUTE,
	advanceTo,
	createContext,
	json,
	loadExtension,
	mockFetch,
	requestsTo,
	text,
	useTestEnvironment,
} from "./harness.ts";

useTestEnvironment();

const ZEN_CREDITS = "https://api.opencode.ai/v1/credits";
const ZEN_SERVER = "https://opencode.ai/_server";

function zenContext(apiKey?: string) {
	return createContext({
		provider: "opencode",
		model: "grok-code",
		auth: apiKey ? { opencode: { apiKey } } : {},
	});
}

describe("OpenCode Zen", () => {
	test("shows credits numerically, without a quota bar", async () => {
		const requests = mockFetch({
			[ZEN_CREDITS]: () => json({ data: { total_credits: 100, used_credits: 25, remaining_credits: 75 } }),
		});
		const extension = await loadExtension();
		const pi = zenContext("zen-key");

		await extension.emit("model_select", pi.ctx);

		expect(pi.row).toBe("zen grok-code · 75.00/100.00 credits · 25% used");
		expect(pi.row).not.toMatch(/[█░]/);
		expect(requests[0]?.headers.get("authorization")).toBe("Bearer zen-key");
	});

	test("falls back to the dashboard when the credits API is unavailable, and stops retrying it", async () => {
		process.env.OPENCODE_ZEN_WORKSPACE_ID = "wrk_test";
		process.env.OPENCODE_ZEN_AUTH_COOKIE = "cookie-value";
		const requests = mockFetch({
			[ZEN_CREDITS]: () => text("<html>Not an API</html>"),
			[ZEN_SERVER]: () =>
				text("{billing:{balance: 1250000000, monthlyUsage: 300000000, reload: true, reloadAmount: 20, reloadTrigger: 5}}"),
		});
		const extension = await loadExtension();
		const pi = zenContext("zen-key");

		await extension.emit("model_select", pi.ctx);
		expect(pi.row).toBe("zen grok-code · balance $12.50 · mo $3.00 · auto $20 @ $5");

		const [serverRequest] = requestsTo(requests, ZEN_SERVER);
		expect(serverRequest?.headers.get("cookie")).toBe("auth=cookie-value");
		expect(new URL(serverRequest?.url ?? "").searchParams.get("args")).toContain("wrk_test");

		advanceTo(MINUTE);
		await extension.emit("agent_settled", pi.ctx);
		expect(requestsTo(requests, ZEN_CREDITS)).toHaveLength(1);
		expect(requestsTo(requests, ZEN_SERVER)).toHaveLength(2);
	});

	test("the fallback balance is shared only within the same workspace", async () => {
		process.env.OPENCODE_ZEN_AUTH_COOKIE = "test-cookie";
		process.env.OPENCODE_ZEN_WORKSPACE_ID = "test-workspace-a";
		let balance = 100000000;
		const requests = mockFetch({ [ZEN_SERVER]: () => text(`{balance: ${balance}}`) });
		await (await loadExtension()).emit("model_select", zenContext().ctx);
		const other = await loadExtension();
		const pi = zenContext();
		balance = 200000000;
		await other.emit("model_select", pi.ctx);
		expect(pi.row).toContain("balance $1.00");
		process.env.OPENCODE_ZEN_WORKSPACE_ID = "test-workspace-b";
		await other.emit("model_select", pi.ctx);
		expect(pi.row).toContain("balance $2.00");
		expect(requests).toHaveLength(2);
	});

	test("reads usage-zen.json and falls back to the workspace page", async () => {
		await writeFile(
			join(AGENT_DIR, "usage-zen.json"),
			JSON.stringify({ workspaceId: "wrk_file", authCookie: "auth=already-prefixed" }),
		);
		const requests = mockFetch({
			[ZEN_SERVER]: () => new Response("server function moved", { status: 404 }),
			"https://opencode.ai/workspace/wrk_file": () => text("<script>{balance: 500000000, reload: false}</script>"),
		});
		const extension = await loadExtension();
		const pi = zenContext();

		await extension.emit("model_select", pi.ctx);

		expect(pi.row).toBe("zen grok-code · balance $5.00");
		expect(requestsTo(requests, ZEN_CREDITS)).toHaveLength(0);
		expect(requestsTo(requests, "https://opencode.ai/workspace/")[0]?.headers.get("cookie")).toBe(
			"auth=already-prefixed",
		);
	});
});
