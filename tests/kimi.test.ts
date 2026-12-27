import { describe, expect, test } from "bun:test";
import {
	DAY,
	HOUR,
	MINUTE,
	advanceTo,
	createContext,
	inFuture,
	json,
	loadExtension,
	mockFetch,
	type ProviderAuth,
	useTestEnvironment,
} from "./harness.ts";

useTestEnvironment();

const KIMI_USAGES = "https://api.kimi.com/coding/v1/usages";

function kimiContext(auth: ProviderAuth = { apiKey: "kimi-key" }) {
	return createContext({ provider: "kimi-coding", model: "kimi-k2", auth: { "kimi-coding": auth } });
}

describe("Kimi for Coding", () => {
	test("renders the five-hour and weekly ratio windows with bars", async () => {
		const requests = mockFetch({
			[KIMI_USAGES]: () =>
				json({
					usages: {
						limit_5h: { used_ratio: 0.42, reset_time: inFuture(2 * HOUR + 30 * MINUTE) },
						limit_7d: { used_ratio: 0.1, reset_time: inFuture(3 * DAY) },
					},
				}),
		});
		const extension = await loadExtension();
		const pi = kimiContext();

		await extension.emit("model_select", pi.ctx);

		expect(pi.row).toBe("kimi kimi-k2 · 5h [███░░░░░] 42% ↻2h30m · wk [█░░░░░░░] 10% ↻3d0h");
		expect(requests).toHaveLength(1);
		expect(requests[0]?.headers.get("authorization")).toBe("Bearer kimi-key");
		expect(requests[0]?.headers.get("user-agent")).toBe("KimiCLI/1.5");
	});

	test("falls back to legacy counts and finds the session window by duration", async () => {
		mockFetch({
			[KIMI_USAGES]: () =>
				json({
					usage: { used: "1,500", limit: "10,000", resetTime: inFuture(5 * DAY) },
					limits: [
						{ window: { duration: 7, timeUnit: "TIME_UNIT_DAY" }, detail: { used: "9", limit: "10" } },
						{
							window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
							detail: { used: "30", limit: "120", resetTime: inFuture(4 * HOUR) },
						},
					],
				}),
		});
		const extension = await loadExtension();
		const pi = kimiContext();

		await extension.emit("model_select", pi.ctx);

		expect(pi.row).toBe("kimi kimi-k2 · 5h [██░░░░░░] 25% ↻4h0m · wk [█░░░░░░░] 15% ↻5d0h");
	});

	test("uses OAuth headers as-is and honors a custom base URL", async () => {
		const requests = mockFetch({
			"https://kimi.example.test/coding/v1/usages": () =>
				json({ usages: { limit_7d: { used_ratio: 0.5, reset_time: inFuture(2 * DAY) } } }),
		});
		const extension = await loadExtension();
		const pi = kimiContext({
			headers: { Authorization: "Bearer oauth-token" },
			baseUrl: "https://kimi.example.test/coding/",
		});

		await extension.emit("model_select", pi.ctx);

		expect(pi.row).toBe("kimi kimi-k2 · wk [████░░░░] 50% ↻2d0h");
		expect(requests[0]?.url).toBe("https://kimi.example.test/coding/v1/usages");
		expect(requests[0]?.headers.get("authorization")).toBe("Bearer oauth-token");
	});

	test("keeps the session bar while the window is missing around a reset", async () => {
		let usages: Record<string, unknown> = {
			limit_5h: { used_ratio: 0.42, reset_time: inFuture(2 * HOUR + 30 * MINUTE) },
			limit_7d: { used_ratio: 0.1, reset_time: inFuture(3 * DAY) },
		};
		mockFetch({ [KIMI_USAGES]: () => json({ usages }) });
		const extension = await loadExtension();
		const pi = kimiContext();

		await extension.emit("model_select", pi.ctx);
		expect(pi.row).toBe("kimi kimi-k2 · 5h [███░░░░░] 42% ↻2h30m · wk [█░░░░░░░] 10% ↻3d0h");

		// The API drops the session window before it resets: keep the last one.
		usages = { limit_7d: usages.limit_7d };
		advanceTo(1 * HOUR);
		await extension.emit("agent_settled", pi.ctx);
		expect(pi.row).toBe("kimi kimi-k2 · 5h [███░░░░░] 42% ↻1h30m · wk [█░░░░░░░] 10% ↻2d23h");

		// Once the cached window's reset time passes, stop showing it.
		advanceTo(3 * HOUR);
		await extension.emit("agent_settled", pi.ctx);
		expect(pi.row).toBe("kimi kimi-k2 · wk [█░░░░░░░] 10% ↻2d21h");
	});

	test("a missing window follows the account across sessions but never follows a login switch", async () => {
		let session: { used_ratio: number; reset_time: string } | undefined = { used_ratio: 0.42, reset_time: inFuture(HOUR) };
		mockFetch({
			[KIMI_USAGES]: () => json({ usages: { limit_5h: session, limit_7d: { used_ratio: 0.1 } } }),
		});
		await (await loadExtension()).emit("model_select", kimiContext().ctx);
		session = undefined;
		advanceTo(MINUTE);
		const extension = await loadExtension();
		const login = { apiKey: "kimi-key" };
		const pi = kimiContext(login);
		await extension.emit("model_select", pi.ctx);
		expect(pi.row).toContain("42% ↻59m");
		login.apiKey = "another-login";
		await extension.emit("model_select", pi.ctx);
		expect(pi.row).toBe("kimi kimi-k2 · wk [█░░░░░░░] 10% ↻?");
	});

	test("shows 'usage n/a' without credentials and makes no request", async () => {
		const requests = mockFetch({});
		const extension = await loadExtension();
		const pi = createContext({ provider: "kimi-coding", model: "kimi-k2" });

		await extension.emit("model_select", pi.ctx);

		expect(pi.row).toBe("kimi kimi-k2 · usage n/a");
		expect(requests).toHaveLength(0);
	});
});
