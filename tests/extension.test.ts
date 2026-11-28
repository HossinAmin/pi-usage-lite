import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Buffer } from "node:buffer";
import {
	DAY,
	HOUR,
	MINUTE,
	createContext,
	inFuture,
	json,
	loadExtension,
	mockFetch,
	requestsTo,
	text,
	useTestEnvironment,
} from "./harness.ts";

useTestEnvironment();

const KIMI_USAGES = "https://api.kimi.com/coding/v1/usages";

function kimiUsage() {
	return json({
		usages: {
			limit_5h: { used_ratio: 0.42, reset_time: inFuture(2 * HOUR + 30 * MINUTE) },
			limit_7d: { used_ratio: 0.1, reset_time: inFuture(3 * DAY) },
		},
	});
}

const KIMI_ROW = "kimi kimi-k2 · 5h [███░░░░░] 42% ↻2h30m · wk [█░░░░░░░] 10% ↻3d0h";

function kimiContext() {
	return createContext({ provider: "kimi-coding", model: "kimi-k2", auth: { "kimi-coding": { apiKey: "kimi-key" } } });
}

describe("registration", () => {
	test("registers both commands and the refresh events", async () => {
		const extension = await loadExtension();

		expect([...extension.commands.keys()]).toEqual(["usage", "usage-all"]);
		expect([...extension.events.keys()].sort()).toEqual(
			["agent_settled", "model_select", "session_shutdown", "session_start"].sort(),
		);
	});
});

describe("usage row", () => {
	test("renders in its own widget below the editor", async () => {
		mockFetch({ [KIMI_USAGES]: kimiUsage });
		const extension = await loadExtension();
		const pi = kimiContext();

		await extension.emit("model_select", pi.ctx);

		expect(pi.widgets).toEqual([{ key: "usage", lines: [KIMI_ROW], placement: "belowEditor" }]);
	});

	test("does nothing without a UI", async () => {
		const requests = mockFetch({ [KIMI_USAGES]: kimiUsage });
		const extension = await loadExtension();
		const pi = createContext({ provider: "kimi-coding", hasUI: false, auth: { "kimi-coding": { apiKey: "kimi-key" } } });

		await extension.emit("model_select", pi.ctx);

		expect(pi.widgets).toEqual([]);
		expect(requests).toHaveLength(0);
	});

	test("stays hidden for unsupported providers and hides when switching to one", async () => {
		mockFetch({ [KIMI_USAGES]: kimiUsage });
		const extension = await loadExtension();
		const unsupported = createContext({ provider: "anthropic" });

		await extension.emit("model_select", unsupported.ctx);
		expect(unsupported.widgets).toEqual([]);

		const pi = kimiContext();
		await extension.emit("model_select", pi.ctx);
		expect(pi.row).toBe(KIMI_ROW);

		pi.selectModel("anthropic", "claude-opus");
		await extension.emit("model_select", pi.ctx);
		expect(pi.widgets.at(-1)).toEqual({ key: "usage", lines: undefined, placement: "belowEditor" });
		expect(pi.row).toBeUndefined();
	});

	test("shows 'usage n/a' until the first success, then keeps the last values on failure", async () => {
		let respond: () => Response | Promise<Response> = () => new Response("unavailable", { status: 503 });
		mockFetch({ [KIMI_USAGES]: () => respond() });
		const extension = await loadExtension();
		const pi = kimiContext();

		await extension.emit("model_select", pi.ctx);
		expect(pi.row).toBe("kimi kimi-k2 · usage n/a");

		respond = kimiUsage;
		await extension.emit("agent_settled", pi.ctx);
		expect(pi.row).toBe(KIMI_ROW);

		respond = () => new Response("unavailable", { status: 503 });
		await extension.emit("agent_settled", pi.ctx);
		expect(pi.row).toBe(KIMI_ROW);

		respond = () => Promise.reject(new TypeError("fetch failed"));
		await extension.emit("agent_settled", pi.ctx);
		expect(pi.row).toBe(KIMI_ROW);
	});
});

describe("refresh timer", () => {
	const spies: Array<{ mockRestore(): void }> = [];
	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
	});

	test("refreshes every 60 seconds and stops on shutdown", async () => {
		let tick: (() => void) | undefined;
		const timer = Symbol("timer");
		const setIntervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
			tick = callback;
			return timer;
		}) as unknown as typeof setInterval);
		const clearIntervalSpy = spyOn(globalThis, "clearInterval").mockImplementation(() => {});
		spies.push(setIntervalSpy, clearIntervalSpy);

		const requests = mockFetch({ [KIMI_USAGES]: kimiUsage });
		const extension = await loadExtension();
		const pi = kimiContext();

		await extension.emit("session_start", pi.ctx);
		expect(setIntervalSpy).toHaveBeenCalledTimes(1);
		expect(setIntervalSpy.mock.calls[0]?.[1]).toBe(60_000);
		expect(requests).toHaveLength(1);

		tick?.();
		await Bun.sleep(0);
		expect(requests).toHaveLength(2);

		await extension.emit("session_shutdown", pi.ctx);
		expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
	});
});

describe("/usage", () => {
	test("refreshes the active provider and confirms", async () => {
		mockFetch({ [KIMI_USAGES]: kimiUsage });
		const extension = await loadExtension();
		const pi = kimiContext();

		await extension.command("usage", pi.ctx);

		expect(pi.row).toBe(KIMI_ROW);
		expect(pi.notifications).toEqual([{ message: "Usage refreshed", type: "info" }]);
	});
});

describe("/usage-all", () => {
	function codexToken(accountId: string): string {
		const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
		return `${encode({ alg: "none" })}.${encode({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })}.sig`;
	}

	test("lists connected providers in order and omits failed fetches", async () => {
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "claude-token";
		// Stale dashboard credentials: Zen looks connected but every request fails.
		process.env.OPENCODE_ZEN_WORKSPACE_ID = "wrk_expired";
		process.env.OPENCODE_ZEN_AUTH_COOKIE = "expired-cookie";
		const requests = mockFetch({
			[KIMI_USAGES]: kimiUsage,
			"https://chatgpt.com/backend-api/wham/usage": () => new Response("unauthorized", { status: 401 }),
			"https://api.anthropic.com/api/oauth/usage": () =>
				json({ five_hour: { utilization: 23, resets_at: inFuture(2 * HOUR + 14 * MINUTE) } }),
			"https://opencode.ai/_server": () => text("<html>Sign in</html>"),
			"https://opencode.ai/workspace/wrk_expired": () => text("<html>Sign in</html>"),
		});
		const extension = await loadExtension();
		const pi = createContext({
			provider: "kimi-coding",
			auth: {
				"kimi-coding": { apiKey: "kimi-key" },
				"openai-codex": { apiKey: codexToken("acct_123") },
			},
		});

		await extension.command("usage-all", pi.ctx);

		expect(pi.notifications).toEqual([
			{
				message: [
					"kimi: 5h [███░░░░░] 42% ↻2h30m · wk [█░░░░░░░] 10% ↻3d0h",
					"claude: 5h [██░░░░░░] 23% ↻2h14m",
				].join("\n"),
				type: "info",
			},
		]);
		// The failed providers were contacted, just not listed.
		expect(requestsTo(requests, "https://chatgpt.com/")).toHaveLength(1);
		expect(requestsTo(requests, "https://opencode.ai/")).toHaveLength(2);
	});

	test("warns when no supported plan is connected", async () => {
		const requests = mockFetch({});
		const extension = await loadExtension();
		const pi = createContext({ provider: "anthropic" });

		await extension.command("usage-all", pi.ctx);

		expect(pi.notifications).toEqual([{ message: "No supported usage plans are connected", type: "warning" }]);
		expect(requests).toHaveLength(0);
	});
});
