import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
	DAY,
	HOUR,
	MINUTE,
	advanceTo,
	codexToken,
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

function pendingKimiRequest() {
	const started = Promise.withResolvers<void>();
	const response = Promise.withResolvers<Response>();
	mockFetch({
		[KIMI_USAGES]: () => {
			started.resolve();
			return response.promise;
		},
	});
	return { started: started.promise, answer: () => response.resolve(kimiUsage()) };
}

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

		advanceTo(MINUTE);
		respond = kimiUsage;
		await extension.emit("agent_settled", pi.ctx);
		expect(pi.row).toBe("kimi kimi-k2 · 5h [███░░░░░] 42% ↻2h29m · wk [█░░░░░░░] 10% ↻2d23h");

		advanceTo(2 * MINUTE);
		respond = () => new Response("unavailable", { status: 503 });
		await extension.emit("agent_settled", pi.ctx);
		expect(pi.row).toContain("42% ↻2h28m");

		advanceTo(3 * MINUTE);
		respond = () => Promise.reject(new TypeError("fetch failed"));
		await extension.emit("agent_settled", pi.ctx);
		expect(pi.row).toContain("42% ↻2h27m");
	});

	test("is redrawn only when it changes", async () => {
		mockFetch({ [KIMI_USAGES]: kimiUsage });
		const extension = await loadExtension();
		const pi = kimiContext();

		await extension.emit("model_select", pi.ctx);
		await extension.emit("agent_settled", pi.ctx);
		expect(pi.widgets).toHaveLength(1);

		pi.selectModel("kimi-coding", "kimi-k3");
		await extension.emit("model_select", pi.ctx);
		expect(pi.widgets).toHaveLength(2);
		expect(pi.row).toStartWith("kimi kimi-k3 ");
	});

	test("does not keep the previous provider's row if the new provider's auth lookup throws", async () => {
		const requests = mockFetch({ [KIMI_USAGES]: kimiUsage });
		const extension = await loadExtension();
		const pi = kimiContext();
		await extension.emit("model_select", pi.ctx);
		expect(pi.row).toBe(KIMI_ROW);

		pi.selectModel("openai-codex", "gpt-5.5");
		spyOn(pi.ctx.modelRegistry, "getProviderAuth").mockRejectedValueOnce(new Error("login unavailable"));
		await extension.emit("model_select", pi.ctx);
		expect(pi.row).toBe("codex gpt-5.5 · usage n/a");
		expect(requests).toHaveLength(1);
	});

	test("ignores numbers that arrive after switching to another provider", async () => {
		const request = pendingKimiRequest();
		const extension = await loadExtension();
		const pi = kimiContext();

		const slow = extension.emit("agent_settled", pi.ctx);
		await request.started;
		pi.selectModel("anthropic", "claude-opus");
		await extension.emit("model_select", pi.ctx);
		request.answer();
		await slow;

		expect(pi.row).toBeUndefined();
	});
});

describe("refresh timers", () => {
	const spies: Array<{ mockRestore(): void }> = [];
	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
	});

	/** Capture intervals by delay instead of running them. */
	function fakeTimers() {
		const running = new Map<number, () => void>();
		const setIntervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void, ms: number) => {
			running.set(ms, callback);
			return ms;
		}) as unknown as typeof setInterval);
		const clearIntervalSpy = spyOn(globalThis, "clearInterval").mockImplementation(((ms: number) => {
			running.delete(ms);
		}) as unknown as typeof clearInterval);
		spies.push(setIntervalSpy, clearIntervalSpy);
		return {
			running,
			async tick(ms: number) {
				await running.get(ms)?.();
			},
		};
	}

	test("one timer checks the shared file every five seconds but requests only when due", async () => {
		const timers = fakeTimers();
		const requests = mockFetch({ [KIMI_USAGES]: kimiUsage });
		const extension = await loadExtension();
		const pi = kimiContext();

		await extension.emit("session_start", pi.ctx);
		expect([...timers.running.keys()]).toEqual([5_000]);
		expect(requests).toHaveLength(1);

		advanceTo(5_000);
		await timers.tick(5_000);
		expect(requests).toHaveLength(1);
		advanceTo(MINUTE);
		await timers.tick(5_000);
		expect(requests).toHaveLength(2);

		await extension.emit("session_shutdown", pi.ctx);
		expect(timers.running.size).toBe(0);
	});

	test("the five-second timer picks up shared numbers without requesting anything", async () => {
		const timers = fakeTimers();
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "claude-token";
		let utilization = 17;
		const requests = mockFetch({
			[KIMI_USAGES]: kimiUsage,
			"https://api.anthropic.com/api/oauth/usage": () => json({ five_hour: { utilization, resets_at: null } }),
		});
		const [idle, other] = [await loadExtension(), await loadExtension()];
		const pi = createContext({
			provider: "claude-bridge",
			model: "opus",
			auth: { "kimi-coding": { apiKey: "kimi-key" } },
		});
		await idle.emit("session_start", pi.ctx);
		expect(pi.row).toContain("17%");

		advanceTo(1_000);
		utilization = 30;
		await other.command("usage", createContext({ provider: "claude-bridge" }).ctx);
		expect(requests).toHaveLength(2);
		await timers.tick(5_000);
		expect(pi.row).toContain("30%");
		expect(requests).toHaveLength(2);

		// The same timer follows a provider switch without leaking the previous reading.
		pi.selectModel("kimi-coding", "kimi-k2");
		await idle.emit("model_select", pi.ctx);
		expect(pi.row).toContain("42%");
		await timers.tick(5_000);
		expect(requests).toHaveLength(3);
		await idle.emit("session_shutdown", pi.ctx);
	});

	test("stop when the session ends during its first refresh", async () => {
		const timers = fakeTimers();
		const request = pendingKimiRequest();
		const extension = await loadExtension();
		const pi = kimiContext();

		const starting = extension.emit("session_start", pi.ctx);
		await request.started;
		await extension.emit("session_shutdown", pi.ctx);
		request.answer();
		await starting;

		expect(timers.running.size).toBe(0);
		expect(pi.widgets).toHaveLength(0);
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

	test("says so when the provider doesn't answer", async () => {
		mockFetch({ [KIMI_USAGES]: () => new Response("unavailable", { status: 503 }) });
		const extension = await loadExtension();
		const pi = kimiContext();

		await extension.command("usage", pi.ctx);

		expect(pi.notifications).toEqual([{ message: "Could not refresh usage", type: "warning" }]);
	});

	test("says so when the model's provider isn't supported", async () => {
		const extension = await loadExtension();
		const pi = createContext({ provider: "anthropic" });

		await extension.command("usage", pi.ctx);

		expect(pi.notifications).toEqual([{ message: "Usage is not available for this model", type: "warning" }]);
	});
});

describe("/usage-all", () => {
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
