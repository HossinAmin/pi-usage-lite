import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { readFile, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	AGENT_DIR,
	HOUR,
	MINUTE,
	NOW,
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

const CACHE = join(AGENT_DIR, "usage-cache.json");
const auth = {
	"kimi-coding": { headers: { Authorization: "Bearer test-kimi-secret" } },
	"openai-codex": { apiKey: codexToken("test-account-id") },
	opencode: { apiKey: "test-zen-secret" },
};

const providers = [
	{
		provider: "kimi-coding",
		url: "https://api.kimi.com/coding/v1/usages",
		interval: MINUTE,
		response: (percent: number) => ({ usages: { limit_5h: { used_ratio: percent / 100, reset_time: inFuture(HOUR) } } }),
	},
	{
		provider: "openai-codex",
		url: "https://chatgpt.com/backend-api/wham/usage",
		interval: MINUTE,
		response: (percent: number) => ({
			rate_limit: { primary_window: { used_percent: percent, limit_window_seconds: 18_000, reset_after_seconds: 3600 } },
		}),
	},
	{
		provider: "claude-bridge",
		url: "https://api.anthropic.com/api/oauth/usage",
		interval: 2 * MINUTE,
		response: (percent: number) => ({ five_hour: { utilization: percent, resets_at: inFuture(HOUR) } }),
	},
	{
		provider: "opencode",
		url: "https://api.opencode.ai/v1/credits",
		interval: MINUTE,
		response: (percent: number) => ({ data: { total_credits: 100, used_credits: percent } }),
	},
];

for (const { provider, url, interval, response } of providers) {
	describe(`${provider} shared usage`, () => {
		test("shares across models and honors a manual refresh even in the same millisecond", async () => {
			process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-claude-secret";
			let percent = 17;
			const requests = mockFetch({ [url]: () => json(response(percent)) });
			const first = await loadExtension();
			const second = await loadExtension();
			const a = createContext({ provider, auth, model: "first-model" });
			const b = createContext({ provider, auth, model: "second-model" });

			await first.emit("model_select", a.ctx);
			await second.emit("model_select", b.ctx);
			expect(requests).toHaveLength(1);
			expect(b.row).toContain("second-model");
			expect(b.row).toContain("17%");

			percent = 30;
			await second.command("usage", b.ctx);
			await first.emit("agent_settled", a.ctx);
			expect(requests).toHaveLength(2);
			expect(a.row).toContain("first-model");
			expect(a.row).toContain("30%");
			expect(b.row).toContain("30%");

			advanceTo(interval - 1);
			await first.emit("agent_settled", a.ctx);
			expect(requests).toHaveLength(2);
			if (provider !== "opencode") expect(a.row).toContain(`↻${60 - interval / MINUTE}m`);
			advanceTo(interval);
			await Promise.all([first.emit("agent_settled", a.ctx), second.emit("agent_settled", b.ctx)]);
			expect(requests).toHaveLength(3);
		});

		test("keeps the last row on a failed /usage but never reports it as a new reading", async () => {
			process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-claude-secret";
			let failed = false;
			const requests = mockFetch({ [url]: () => (failed ? json({}, { status: 503 }) : json(response(17))) });
			const extension = await loadExtension();
			const pi = createContext({ provider, auth });
			await extension.emit("model_select", pi.ctx);
			failed = true;
			await extension.command("usage", pi.ctx);
			expect(requests).toHaveLength(2);
			expect(pi.row).toContain("17%");
			expect(pi.notifications.at(-1)?.type).toBe("warning");
		});
	});
}

test("different providers fetch concurrently and merge all results into one private file", async () => {
	process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-claude-secret";
	process.env.OPENCODE_ZEN_WORKSPACE_ID = "test-workspace-id";
	process.env.OPENCODE_ZEN_AUTH_COOKIE = "test-cookie";
	let started = 0;
	const allStarted = Promise.withResolvers<void>();
	const routes = providers.map(({ url, response }, index) => [
		url,
		async () => {
			// Holding a write lock during network I/O would prevent the other providers from starting.
			if (++started === providers.length) allStarted.resolve();
			await allStarted.promise;
			return json({ ...response(20 + index), ignored: "unrelated-response-field" });
		},
	] as const);
	const requests = mockFetch(Object.fromEntries(routes));
	const sessions = await Promise.all(
		providers.map(async ({ provider }) => ({ extension: await loadExtension(), pi: createContext({ provider, auth }) })),
	);
	await Promise.all(sessions.map(({ extension, pi }) => extension.emit("model_select", pi.ctx)));

	expect(await readdir(AGENT_DIR)).toEqual(["usage-cache.json"]);
	expect((await stat(CACHE)).mode & 0o777).toBe(0o600);
	const content = await readFile(CACHE, "utf8");
	expect(content).not.toMatch(/secret|test-account-id|test-workspace-id|test-cookie|unrelated-response-field/);
	expect(content).not.toContain(auth["openai-codex"].apiKey);

	const reader = await loadExtension();
	const pi = createContext({ auth });
	await reader.command("usage-all", pi.ctx);
	const lines = pi.notifications[0]?.message.split("\n");
	expect(lines).toHaveLength(providers.length);
	for (const index of providers.keys()) expect(lines?.[index]).toContain(`${20 + index}%`);
	expect(requests).toHaveLength(providers.length);
});

test("a paused writer cannot replace a newer reading after another session takes over its lock", async () => {
	const firstResponse = Promise.withResolvers<Response>();
	const started = Promise.withResolvers<void>();
	let calls = 0;
	mockFetch({
		"https://api.opencode.ai/v1/credits": () => {
			if (++calls === 1) {
				started.resolve();
				return firstResponse.promise;
			}
			return json({ data: { total_credits: 100, used_credits: 31 } });
		},
	});
	const pi = createContext({ provider: "opencode", auth });
	const slow = (await loadExtension()).emit("model_select", pi.ctx);
	await started.promise;
	const [directory] = await readdir(AGENT_DIR);
	const lock = join(AGENT_DIR, directory!);
	const [owner] = await readdir(lock);
	const expired = new Date(NOW.getTime() - MINUTE);
	await utimes(join(lock, owner!), expired, expired);

	const other = createContext({ provider: "opencode", auth });
	await (await loadExtension()).emit("model_select", other.ctx);
	expect(other.row).toContain("31% used");
	firstResponse.resolve(json({ data: { total_credits: 100, used_credits: 17 } }));
	await slow;
	await (await loadExtension()).emit("model_select", pi.ctx);
	expect(pi.row).toContain("31% used");
	expect(calls).toBe(2);
	expect(await readdir(AGENT_DIR)).toEqual(["usage-cache.json"]);
});

test("switching accounts or signing out in the same session never shows another login's usage", async () => {
	const url = "https://chatgpt.com/backend-api/wham/usage";
	const requests = mockFetch({
		[url]: (request) => {
			const used = request.headers.get("chatgpt-account-id") === "work" ? 23 : 71;
			return json({ rate_limit: { primary_window: { used_percent: used } } });
		},
	});
	const extension = await loadExtension();
	const credentials = { apiKey: codexToken("work") };
	const pi = createContext({ provider: "openai-codex", auth: { "openai-codex": credentials } });
	for (const [account, percent] of [["work", "23%"], ["personal", "71%"], ["work", "23%"], ["", "usage n/a"]] as const) {
		credentials.apiKey = account ? codexToken(account) : "";
		await extension.emit("model_select", pi.ctx);
		expect(pi.row).toContain(percent);
	}
	expect(requests).toHaveLength(2);
});

test("a pending request from a previous login cannot repaint the selected model", async () => {
	const started = Promise.withResolvers<void>();
	const delayed = Promise.withResolvers<Response>();
	mockFetch({
		"https://api.opencode.ai/v1/credits": (request) => {
			if (request.headers.get("authorization") === "Bearer first") {
				started.resolve();
				return delayed.promise;
			}
			return json({ data: { total_credits: 100, used_credits: 71 } });
		},
	});
	const credentials = { apiKey: "first" };
	const pi = createContext({ provider: "opencode", auth: { opencode: credentials } });
	const extension = await loadExtension();
	const pending = extension.emit("agent_settled", pi.ctx);
	await started.promise;
	credentials.apiKey = "second";
	pi.selectModel("opencode", "new-model");
	await extension.emit("model_select", pi.ctx);
	delayed.resolve(json({ data: { total_credits: 100, used_credits: 17 } }));
	await pending;
	expect(pi.row).toContain("71% used");
});

test("a rate limit only delays the affected account, and /usage bypasses its cooldown", async () => {
	const kimi = "https://api.kimi.com/coding/v1/usages";
	const zen = "https://api.opencode.ai/v1/credits";
	let limited = true;
	const requests = mockFetch({
		[kimi]: () => (limited ? json({}, { status: 429 }) : json({ usages: { limit_7d: { used_ratio: 0.2 } } })),
		[zen]: () => json({ data: { total_credits: 100, used_credits: 50 } }),
	});
	const pi = createContext({ provider: "kimi-coding", auth });
	const first = await loadExtension();
	const second = await loadExtension();
	await first.emit("model_select", pi.ctx);
	advanceTo(MINUTE);
	await second.emit("agent_settled", pi.ctx);
	await second.emit("model_select", createContext({ provider: "opencode", auth }).ctx);
	expect(requestsTo(requests, kimi)).toHaveLength(1);
	expect(requestsTo(requests, zen)).toHaveLength(1);
	limited = false;
	await first.command("usage", pi.ctx);
	expect(requestsTo(requests, kimi)).toHaveLength(2);
	expect(pi.row).toContain("20%");
});

for (const status of [503, 429]) {
	test(`a failed /usage (${status}) cannot shorten a shared Retry-After deadline`, async () => {
		const url = "https://api.kimi.com/coding/v1/usages";
		let attempts = 0;
		const requests = mockFetch({
			[url]: () => {
				if (++attempts === 1) return json({}, { status: 429, headers: { "retry-after": "1800" } });
				if (attempts === 2) return json({}, { status });
				return json({ usages: { limit_7d: { used_ratio: 0.31 } } });
			},
		});
		const first = await loadExtension();
		const other = await loadExtension();
		const pi = createContext({ provider: "kimi-coding", auth });
		await first.emit("model_select", pi.ctx);
		advanceTo(MINUTE);
		await first.command("usage", pi.ctx);
		expect(requests).toHaveLength(2);
		expect(pi.notifications.at(-1)?.type).toBe("warning");

		advanceTo(30 * MINUTE - 1);
		await other.emit("agent_settled", pi.ctx);
		expect(requests).toHaveLength(2);
		advanceTo(30 * MINUTE);
		await other.emit("agent_settled", pi.ctx);
		expect(requests).toHaveLength(3);
		expect(pi.row).toContain("31%");
	});
}

test("/usage-all omits failed readings even when the row has a previous success", async () => {
	const url = "https://api.opencode.ai/v1/credits";
	const pi = createContext({ provider: "opencode", auth: { opencode: auth.opencode } });
	const extension = await loadExtension();
	mockFetch({ [url]: () => json({ data: { total_credits: 100, used_credits: 42 } }) });
	await extension.emit("model_select", pi.ctx);
	const requests = mockFetch({ [url]: () => json({}, { status: 401 }) });
	advanceTo(MINUTE);
	await extension.emit("agent_settled", pi.ctx);
	await (await loadExtension()).command("usage-all", pi.ctx);
	expect(pi.row).toContain("42% used");
	expect(pi.notifications[0]?.message).toBe("No supported usage plans are connected");
	expect(requests).toHaveLength(1);
});

describe("shared cache size", () => {
	const limit = 256 * 1024;
	const credits = "https://api.opencode.ai/v1/credits";

	test("accepts exactly 256 KiB but ignores and rebuilds a larger file even if it contains valid JSON", async () => {
		let used = 17;
		const requests = mockFetch({ [credits]: () => json({ data: { total_credits: 100, used_credits: used } }) });
		const pi = createContext({ provider: "opencode", auth });
		await (await loadExtension()).emit("model_select", pi.ctx);
		const saved = await readFile(CACHE, "utf8");
		const full = saved + " ".repeat(limit - Buffer.byteLength(saved));

		used = 31;
		await writeFile(CACHE, full);
		await (await loadExtension()).emit("model_select", pi.ctx);
		expect(pi.row).toContain("17% used");
		expect(requests).toHaveLength(1);

		await writeFile(CACHE, full + " ");
		await (await loadExtension()).emit("model_select", pi.ctx);
		expect(pi.row).toContain("31% used");
		expect(requests).toHaveLength(2);
		expect((await stat(CACHE)).size).toBeLessThan(limit);
	});

	test("evicts only the oldest entries needed to fit the UTF-8 bytes, without an account limit", async () => {
		const entry = (age: number, value: string) => ({
			revision: "fixture",
			triedAt: NOW.getTime() - age,
			waitMs: MINUTE,
			fetchedAt: NOW.getTime() - age,
			parts: [value],
		});
		const store = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`account-${i}`, entry(i, "small")]));
		// Put the oldest entries last. Removing the smallest one alone won't make enough room.
		store.recent = entry(0, "");
		store.older = entry(MINUTE, "x".repeat(1024));
		store.oldest = entry(2 * MINUTE, "small");
		const remaining = limit - Buffer.byteLength(JSON.stringify(store));
		store.recent.parts[0] = "█".repeat(Math.floor(remaining / 3));
		await writeFile(CACHE, JSON.stringify(store));

		const requests = mockFetch({ [credits]: () => json({ data: { total_credits: 100, used_credits: 42 } }) });
		const pi = createContext({ provider: "opencode", auth });
		await (await loadExtension()).emit("model_select", pi.ctx);
		expect((await stat(CACHE)).size).toBeLessThanOrEqual(limit);
		const saved = JSON.parse(await readFile(CACHE, "utf8"));
		expect(saved.oldest).toBeUndefined();
		expect(saved.older).toBeUndefined();
		expect(saved.recent).toEqual(store.recent);
		expect(Object.keys(saved)).toHaveLength(82); // 80 small accounts, recent, and the new reading.
		await (await loadExtension()).emit("model_select", pi.ctx);
		expect(requests).toHaveLength(1);
	});

	test("a single reading too large to share leaves the other accounts intact", async () => {
		process.env.OPENCODE_ZEN_WORKSPACE_ID = "test-workspace";
		process.env.OPENCODE_ZEN_AUTH_COOKIE = "test-cookie";
		mockFetch({
			"https://api.kimi.com/coding/v1/usages": () => json({ usages: { limit_7d: { used_ratio: 0.2 } } }),
			"https://opencode.ai/_server": () =>
				text(`{balance: 0, reload: true, reloadAmount: ${"1".repeat(limit)}, reloadTrigger: 1}`),
		});
		const extension = await loadExtension();
		await extension.emit("model_select", createContext({ provider: "kimi-coding", auth }).ctx);
		const before = await readFile(CACHE, "utf8");
		const pi = createContext({ provider: "opencode" });
		await extension.emit("model_select", pi.ctx);
		expect(pi.row?.length).toBeGreaterThan(limit);
		expect((await stat(CACHE)).size).toBe(Buffer.byteLength(before));
		expect(await readFile(CACHE, "utf8")).toBe(before);
	});
});

test("a malformed shared file is replaced on the next successful request", async () => {
	await writeFile(CACHE, "{broken");
	mockFetch({ "https://api.opencode.ai/v1/credits": () => json({ data: { total_credits: 100, used_credits: 42 } }) });
	const pi = createContext({ provider: "opencode", auth });
	await (await loadExtension()).emit("model_select", pi.ctx);
	expect(pi.row).toContain("42% used");
	expect(JSON.parse(await readFile(CACHE, "utf8"))).toBeObject();
});
