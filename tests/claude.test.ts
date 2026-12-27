import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { chmod, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	AGENT_DIR,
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

	test("reuses a valid stored token and requests usage every two minutes", async () => {
		await writeCredentials(NOW.getTime() + HOUR);
		const requests = mockFetch({ [CLAUDE_USAGE]: usageWindows });
		const extension = await loadExtension();
		const pi = claudeContext();

		await extension.emit("model_select", pi.ctx);
		expect(pi.row).toBe("claude claude-sonnet-4-5 · 5h [██░░░░░░] 23% ↻2h14m");
		expect(requests[0]?.headers.get("authorization")).toBe("Bearer old-access");

		advanceTo(2 * MINUTE - 1);
		await extension.emit("agent_settled", pi.ctx);
		expect(requestsTo(requests, CLAUDE_USAGE)).toHaveLength(1);

		advanceTo(2 * MINUTE);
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

	for (const action of ["switch", "logout"] as const) {
		test(`does not undo a concurrent account ${action} while renewing`, async () => {
			await writeCredentials(NOW.getTime() + 6 * MINUTE);
			const replacement = JSON.stringify({ claudeAiOauth: { accessToken: "other-login" } });
			const requests = mockFetch({
				[CLAUDE_USAGE]: usageWindows,
				[CLAUDE_TOKEN]: async () => {
					// Claude Code can update this file without taking the extension's lock.
					if (action === "switch") await writeFile(CREDENTIALS, replacement);
					else await rm(CREDENTIALS);
					return json({ access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 28_800 });
				},
			});
			const extension = await loadExtension();
			const pi = claudeContext();
			await extension.emit("model_select", pi.ctx);
			expect(pi.row).toContain("23%");

			advanceTo(2 * MINUTE);
			await extension.command("usage", pi.ctx);

			expect(requestsTo(requests, CLAUDE_TOKEN)).toHaveLength(1);
			if (action === "switch") expect(await readFile(CREDENTIALS, "utf8")).toBe(replacement);
			expect(await readdir(CLAUDE_CONFIG_DIR)).toEqual(action === "switch" ? [".credentials.json"] : []);
			expect(requestsTo(requests, CLAUDE_USAGE)).toHaveLength(1);
			expect(pi.row).toContain("usage n/a");
			expect(pi.notifications.at(-1)?.type).toBe("warning");
		});
	}

	test("keeps unrelated credential changes made during a renewal", async () => {
		await writeCredentials(NOW.getTime() - 1_000);
		mockFetch({
			[CLAUDE_TOKEN]: async () => {
				const credentials = await readCredentials();
				credentials.claudeAiOauth.subscriptionType = "max";
				credentials.mcpOAuth = { server: { accessToken: "mcp-token" } };
				await writeFile(CREDENTIALS, JSON.stringify(credentials));
				return json({ access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 28_800 });
			},
			[CLAUDE_USAGE]: usageWindows,
		});
		const pi = claudeContext();
		await (await loadExtension()).emit("model_select", pi.ctx);

		expect(pi.row).toContain("23%");
		expect(await readCredentials()).toEqual({
			claudeAiOauth: {
				accessToken: "rotated",
				refreshToken: "rotated-refresh",
				expiresAt: NOW.getTime() + 28_800_000,
				scopes: ["user:inference", "user:profile"],
				subscriptionType: "max",
			},
			mcpOAuth: { server: { accessToken: "mcp-token" } },
		});
		expect(await readdir(CLAUDE_CONFIG_DIR)).toEqual([".credentials.json"]);
	});

	test("waits out a half-written credential file instead of losing the renewed login", async () => {
		await writeCredentials(NOW.getTime() - 1_000);
		const complete = await readFile(CREDENTIALS, "utf8");
		let finished: Promise<void> | undefined;
		mockFetch({
			[CLAUDE_TOKEN]: async () => {
				await writeFile(CREDENTIALS, complete.slice(0, 20));
				finished = Bun.sleep(40).then(() => writeFile(CREDENTIALS, complete));
				return json({ access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 28_800 });
			},
			[CLAUDE_USAGE]: usageWindows,
		});
		const pi = claudeContext();
		await (await loadExtension()).emit("model_select", pi.ctx);
		await finished;
		expect(pi.row).toContain("23%");
		expect((await readCredentials()).claudeAiOauth.refreshToken).toBe("rotated-refresh");
	});

	for (const [change, login] of [
		["renewal by Claude Code", { accessToken: "theirs", refreshToken: "their-refresh" }],
		["logout that keeps the file", undefined],
	] as const) {
		test(`does not overwrite a concurrent ${change}`, async () => {
			await writeCredentials(NOW.getTime() - 1_000);
			const replacement = JSON.stringify({ claudeAiOauth: login, mcpOAuth: {} });
			mockFetch({
				[CLAUDE_TOKEN]: async () => {
					await writeFile(CREDENTIALS, replacement);
					return json({ access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 28_800 });
				},
				[CLAUDE_USAGE]: usageWindows,
			});
			const pi = claudeContext();
			await (await loadExtension()).emit("model_select", pi.ctx);
			expect(await readFile(CREDENTIALS, "utf8")).toBe(replacement);
			expect(pi.row).toContain("usage n/a");
		});
	}

	// Permissions don't stop root.
	test.skipIf(process.getuid?.() === 0)("uses a read-only login until it expires, but never renews it", async () => {
		await writeCredentials(NOW.getTime() + 4 * MINUTE);
		const requests = mockFetch({
			[CLAUDE_TOKEN]: () => json({ access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 28_800 }),
			[CLAUDE_USAGE]: usageWindows,
		});
		const [first, second] = [await loadExtension(), await loadExtension()];
		const pi = claudeContext();
		await chmod(CLAUDE_CONFIG_DIR, 0o500);
		try {
			// Sessions still coordinate, through the agent directory.
			await Promise.all([first.emit("model_select", pi.ctx), second.emit("model_select", claudeContext().ctx)]);
			expect(requestsTo(requests, CLAUDE_USAGE)).toHaveLength(1);
			await first.command("usage", pi.ctx);
			expect(pi.row).toContain("23%");
			expect(pi.notifications.at(-1)?.type).toBe("info");
			expect(requestsTo(requests, CLAUDE_USAGE)).toHaveLength(2);

			advanceTo(4 * MINUTE);
			await first.command("usage", pi.ctx);
			expect(pi.notifications.at(-1)?.type).toBe("warning");
			expect(requestsTo(requests, CLAUDE_USAGE)).toHaveLength(2);
			expect(requestsTo(requests, CLAUDE_TOKEN)).toHaveLength(0);
		} finally {
			await chmod(CLAUDE_CONFIG_DIR, 0o700);
		}
	});

	test("renews the target of a credential symlink without replacing the link", async () => {
		const target = join(CLAUDE_CONFIG_DIR, "login.json");
		await writeCredentials(NOW.getTime() - 1_000);
		await rename(CREDENTIALS, target);
		await symlink("login.json", CREDENTIALS);
		mockFetch({
			[CLAUDE_TOKEN]: () => json({ access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 28_800 }),
			[CLAUDE_USAGE]: usageWindows,
		});
		const pi = claudeContext();
		await (await loadExtension()).emit("model_select", pi.ctx);

		expect(pi.row).toContain("23%");
		expect(await readlink(CREDENTIALS)).toBe("login.json");
		expect(JSON.parse(await readFile(target, "utf8")).claudeAiOauth.accessToken).toBe("rotated");
		expect((await stat(target)).mode & 0o777).toBe(0o600);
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

/** Open Pi sessions. Each loads its own copy of the extension, like separate processes. */
async function openSessions(count: number) {
	return Promise.all(
		Array.from({ length: count }, async () => {
			const extension = await loadExtension();
			const pi = claudeContext();
			return {
				pi,
				refresh: () => extension.emit("agent_settled", pi.ctx),
				usage: () => extension.command("usage", pi.ctx),
				usageAll: () => extension.command("usage-all", pi.ctx),
				/** The percentage on screen, such as "17%". */
				get percent() {
					return pi.row?.match(/\d+%/)?.[0];
				},
			};
		}),
	);
}

/** A fake usage endpoint whose number, status, and speed can change during a test. */
function claudeEndpoint(utilization: number) {
	process.env.CLAUDE_CODE_OAUTH_TOKEN = "env-token";
	const endpoint = {
		utilization,
		status: 200,
		headers: {} as Record<string, string>,
		delayMs: 0,
		requests: [] as Request[],
	};
	endpoint.requests = mockFetch({
		[CLAUDE_USAGE]: async () => {
			if (endpoint.delayMs) await Bun.sleep(endpoint.delayMs);
			return endpoint.status === 200
				? json({ five_hour: { utilization: endpoint.utilization, resets_at: null } })
				: json({ error: {} }, { status: endpoint.status, headers: endpoint.headers });
		},
	});
	return endpoint;
}

describe("Claude usage across sessions", () => {
	test("every session shows the numbers that one of them requested", async () => {
		const endpoint = claudeEndpoint(17);
		const sessions = await openSessions(3);

		for (const [index, utilization] of [17, 21, 30].entries()) {
			advanceTo(index * MINUTE);
			endpoint.utilization = utilization;
			await sessions[index]?.refresh();
		}
		for (const session of sessions) await session.refresh();

		expect(sessions.map((session) => session.percent)).toEqual(["30%", "30%", "30%"]);
		expect(endpoint.requests).toHaveLength(2);
	});

	test("/usage requests new numbers even when the saved ones are recent", async () => {
		const endpoint = claudeEndpoint(17);
		const [first, second] = await openSessions(2);
		await first?.refresh();

		advanceTo(1_000);
		endpoint.utilization = 30;
		await first?.usage();
		expect(first?.percent).toBe("30%");
		expect(first?.pi.notifications).toEqual([{ message: "Usage refreshed", type: "info" }]);
		expect(endpoint.requests).toHaveLength(2);

		await second?.refresh();
		expect(second?.percent).toBe("30%");
		expect(endpoint.requests).toHaveLength(2);
	});

	test("/usage says so when the request fails, and keeps the last numbers", async () => {
		const endpoint = claudeEndpoint(17);
		const [session] = await openSessions(1);
		await session?.refresh();

		advanceTo(1_000);
		endpoint.status = 429;
		await session?.usage();

		expect(session?.percent).toBe("17%");
		expect(session?.pi.notifications).toEqual([{ message: "Could not refresh usage", type: "warning" }]);
	});

	test("all sessions back off together while rate limited", async () => {
		const endpoint = claudeEndpoint(17);
		const sessions = await openSessions(3);
		const requestsAt = async (minute: number) => {
			const before = endpoint.requests.length;
			for (const early of [1, 0]) {
				advanceTo(minute * MINUTE - early);
				for (const session of sessions) await session.refresh();
				if (early) expect(endpoint.requests).toHaveLength(before);
			}
			return endpoint.requests.length - before;
		};
		await sessions[0]?.refresh();

		endpoint.status = 429;
		// Then pauses of 5, 10, 15, and 15 minutes, with one request after each.
		for (const minute of [2, 7, 17, 32, 47]) expect(await requestsAt(minute)).toBe(1);
		expect(sessions.map((session) => session.percent)).toEqual(["17%", "17%", "17%"]);

		endpoint.status = 200;
		endpoint.utilization = 30;
		expect(await requestsAt(62)).toBe(1);
		expect(sessions.map((session) => session.percent)).toEqual(["30%", "30%", "30%"]);
		// Back to normal.
		expect(await requestsAt(64)).toBe(1);
	});

	test("waits for Retry-After when it is longer", async () => {
		const endpoint = claudeEndpoint(17);
		const [session] = await openSessions(1);
		endpoint.status = 429;
		endpoint.headers = { "retry-after": "1800" };
		await session?.refresh();

		advanceTo(30 * MINUTE - 1);
		await session?.refresh();
		expect(endpoint.requests).toHaveLength(1);

		advanceTo(30 * MINUTE);
		await session?.refresh();
		expect(endpoint.requests).toHaveLength(2);
	});

	test("retries other failures after a minute", async () => {
		const endpoint = claudeEndpoint(17);
		const [first, second] = await openSessions(2);
		endpoint.status = 503;
		await first?.refresh();
		expect(first?.pi.row).toBe("claude claude-sonnet-4-5 · usage n/a");

		advanceTo(MINUTE - 1);
		await second?.refresh();
		expect(endpoint.requests).toHaveLength(1);

		advanceTo(MINUTE);
		endpoint.status = 200;
		await second?.refresh();
		expect(second?.percent).toBe("17%");
		expect(endpoint.requests).toHaveLength(2);
	});
});

describe("Claude usage lock", () => {
	test("only one session requests when all refresh at once", async () => {
		// File timestamps come from the real clock, so tests that contend for the lock use it too.
		setSystemTime();
		const endpoint = claudeEndpoint(30);
		endpoint.delayMs = 20;
		const sessions = await openSessions(6);

		await Promise.all(sessions.map((session) => session.refresh()));
		for (const session of sessions) await session.refresh();

		expect(sessions.map((session) => session.percent)).toEqual(Array(6).fill("30%"));
		expect(endpoint.requests).toHaveLength(1);
	});

	test("only one session renews an expired login", async () => {
		setSystemTime();
		await writeCredentials(Date.now() - 1_000);
		const requests = mockFetch({
			[CLAUDE_TOKEN]: async () => {
				await Bun.sleep(20);
				return json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 28_800 });
			},
			[CLAUDE_USAGE]: () => json({ five_hour: { utilization: 30, resets_at: null } }),
		});
		const sessions = await openSessions(6);

		await Promise.all(sessions.map((session, index) => (index % 2 ? session.usageAll() : session.refresh())));
		for (const session of sessions) await session.refresh();

		expect(sessions.map((session) => session.percent)).toEqual(Array(6).fill("30%"));
		expect(requestsTo(requests, CLAUDE_TOKEN)).toHaveLength(1);
		expect(requestsTo(requests, CLAUDE_USAGE)).toHaveLength(1);
	});

	test("a failed renewal also backs off across sessions instead of retrying on every tick", async () => {
		await writeCredentials(NOW.getTime() - 1_000);
		const requests = mockFetch({ [CLAUDE_TOKEN]: () => json({}, { status: 503 }) });
		const sessions = await openSessions(3);
		for (const session of sessions) await session.refresh();
		advanceTo(5_000);
		for (const session of sessions) await session.refresh();
		expect(requestsTo(requests, CLAUDE_TOKEN)).toHaveLength(1);
		advanceTo(MINUTE);
		await sessions[1]?.refresh();
		expect(requestsTo(requests, CLAUDE_TOKEN)).toHaveLength(2);
	});

	for (const [reason, response, pauses] of [
		["rate limit", () => json({}, { status: 429 }), [5, 15, 30]],
		["Retry-After", () => json({}, { status: 429, headers: { "retry-after": "1800" } }), [30, 60]],
		["rejected refresh token", () => json({ error: "invalid_grant" }, { status: 400 }), [15, 30]],
	] as const) {
		test(`a renewal ${reason} pauses every session, but not a new login`, async () => {
			await writeCredentials(NOW.getTime() - 1_000);
			const requests = mockFetch({ [CLAUDE_TOKEN]: response, [CLAUDE_USAGE]: usageWindows });
			const sessions = await openSessions(2);
			await sessions[0]?.refresh();
			for (const [index, minute] of pauses.entries()) {
				advanceTo(minute * MINUTE - 1);
				for (const session of sessions) await session.refresh();
				expect(requestsTo(requests, CLAUDE_TOKEN)).toHaveLength(index + 1);
				advanceTo(minute * MINUTE);
				for (const session of sessions) await session.refresh();
				expect(requestsTo(requests, CLAUDE_TOKEN)).toHaveLength(index + 2);
			}
			await writeFile(CREDENTIALS, JSON.stringify({ claudeAiOauth: { accessToken: "new-login" } }));
			await sessions[1]?.refresh();
			expect(sessions[1]?.percent).toBe("23%");
		});
	}

	test("/usage waits for a request that another session is already making", async () => {
		setSystemTime();
		const endpoint = claudeEndpoint(30);
		endpoint.delayMs = 50;
		const [first, second] = await openSessions(2);

		const automatic = first?.refresh();
		while (endpoint.requests.length === 0) await Bun.sleep(1);
		await second?.usage();
		await automatic;

		expect(second?.percent).toBe("30%");
		expect(second?.pi.notifications).toEqual([{ message: "Usage refreshed", type: "info" }]);
		expect(endpoint.requests).toHaveLength(1);
	});

	describe("owner checks", () => {
		/** Leave a lock behind as if the process `pid` was still using it. */
		async function heldLock(pid: number, scope?: string) {
			process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-login";
			let marker = "";
			const requests = mockFetch({
				[CLAUDE_USAGE]: async () => {
					if (!marker) {
						const name = (await readdir(AGENT_DIR)).find((file) => file.endsWith(".lock"))!;
						const [owner = ""] = await readdir(join(AGENT_DIR, name));
						marker = join(AGENT_DIR, name, owner);
					}
					return json({ five_hour: { utilization: 30 } });
				},
			});
			const [session] = await openSessions(1);
			await session!.usage();
			const [, ownScope = ""] = marker.match(/owner-([0-9a-f]{32})-/) ?? [];
			expect(marker).toContain(`-${process.pid}-`);
			const path = marker.replace(`${ownScope}-${process.pid}-`, `${scope ?? ownScope}-${pid}-`);
			await mkdir(join(path, ".."));
			await writeFile(path, "");
			return { session: session!, requests, release: () => rm(join(path, ".."), { recursive: true }) };
		}

		async function deadProcess(): Promise<number> {
			const child = Bun.spawn([process.execPath, "--version"], { stdout: "ignore" });
			await child.exited;
			return child.pid;
		}

		/** Make command waits pass without really waiting. */
		function fakeWait() {
			let now = 0;
			const spy = spyOn(performance, "now").mockImplementation(() => now);
			return { passTo: (ms: number) => void (now = ms), restore: () => spy.mockRestore() };
		}

		test("a dead session's lock is taken over right away, even by automatic refreshes", async () => {
			const { session, requests } = await heldLock(await deadProcess());
			advanceTo(2 * MINUTE);
			await session.refresh();
			expect(requests).toHaveLength(2);
			expect(await readdir(AGENT_DIR)).toEqual(["usage-cache.json"]);
		});

		test("a process that can't be checked from here is never assumed dead", async () => {
			const { session, requests } = await heldLock(await deadProcess(), "0".repeat(32));
			const wait = fakeWait();
			try {
				advanceTo(2 * MINUTE);
				await session.refresh();
				const usage = session.usage();
				await Bun.sleep(60);
				wait.passTo(15_000);
				await usage;
			} finally {
				wait.restore();
			}
			expect(requests).toHaveLength(1);
			expect(session.pi.notifications.at(-1)?.type).toBe("warning");
		});

		for (const released of [true, false]) {
			test(`/usage waits longer for a running session, ${released ? "until it finishes" : "but not forever"}`, async () => {
				const { session, requests, release } = await heldLock(process.pid);
				const wait = fakeWait();
				try {
					let done = false;
					const usage = session.usage().then(() => void (done = true));
					await Bun.sleep(60);
					wait.passTo(44_000);
					await Bun.sleep(60);
					expect(done).toBe(false);
					if (released) await release();
					else wait.passTo(45_000);
					await usage;
				} finally {
					wait.restore();
				}
				expect(requests).toHaveLength(released ? 2 : 1);
				expect(session.pi.notifications.at(-1)?.type).toBe(released ? "info" : "warning");
			});
		}
	});

	test("takes over a lock only after its session must have died", async () => {
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-login";
		let requestLock: string | undefined;
		let utilization = 17;
		const requests = mockFetch({
			[CLAUDE_USAGE]: async () => {
				requestLock = (await readdir(AGENT_DIR)).find((file) => file.endsWith(".lock"));
				return json({ five_hour: { utilization } });
			},
		});
		const [session] = await openSessions(1);
		await session?.refresh();
		expect(requestLock).toBeDefined();
		const lock = join(AGENT_DIR, requestLock!);
		await mkdir(lock);
		const marker = join(lock, "owner-another-session");
		await writeFile(marker, "");
		const lockedAt = (ms: number) => utimes(marker, new Date(NOW.getTime() + ms), new Date(NOW.getTime() + ms));

		advanceTo(10 * MINUTE);
		utilization = 30;
		await lockedAt(9 * MINUTE + 1);
		await session?.refresh();
		expect(session?.percent).toBe("17%");
		expect(requests).toHaveLength(1);

		await lockedAt(9 * MINUTE);
		await session?.refresh();
		expect(session?.percent).toBe("30%");
		// No lock or temporary file stays behind.
		expect(await readdir(AGENT_DIR)).toEqual(["usage-cache.json"]);
	});
});

describe("saved Claude usage", () => {
	test("is kept apart for different logins", async () => {
		const requests = mockFetch({
			[CLAUDE_USAGE]: (request) => {
				const utilization = request.headers.get("authorization") === "Bearer work" ? 64 : 17;
				return json({ five_hour: { utilization, resets_at: null } });
			},
		});
		const [work, personal] = await openSessions(2);

		for (let round = 0; round < 2; round++) {
			process.env.CLAUDE_CODE_OAUTH_TOKEN = "work";
			await work?.refresh();
			process.env.CLAUDE_CODE_OAUTH_TOKEN = "personal";
			await personal?.refresh();
		}

		expect([work?.percent, personal?.percent]).toEqual(["64%", "17%"]);
		expect(requests).toHaveLength(2);
	});

	test("never carries over to an unknown token, even in the same login file", async () => {
		await writeCredentials(NOW.getTime() + HOUR);
		let status = 200;
		mockFetch({ [CLAUDE_USAGE]: () => (status === 200 ? usageWindows() : json({}, { status })) });
		const [session] = await openSessions(1);
		await session?.refresh();
		expect(session?.percent).toBe("23%");

		// This may be a renewal by Claude Code or another account. The file doesn't say which.
		status = 503;
		await writeFile(CREDENTIALS, JSON.stringify({ claudeAiOauth: { accessToken: "unknown" } }));
		await session?.refresh();
		expect(session?.pi.row).toContain("usage n/a");
	});

	test("holds no credentials and is private to the user", async () => {
		claudeEndpoint(17);
		const [session] = await openSessions(1);
		await session?.refresh();

		const [name = ""] = await readdir(AGENT_DIR);
		const path = join(AGENT_DIR, name);
		expect(name).toBe("usage-cache.json");
		expect(await readFile(path, "utf8")).not.toContain("env-token");
		expect((await stat(path)).mode & 0o777).toBe(0o600);
	});

	test("is not shown by a new session once it is older than a five-hour window", async () => {
		const endpoint = claudeEndpoint(17);
		const [first] = await openSessions(1);
		await first?.refresh();
		endpoint.status = 503;

		advanceTo(5 * HOUR);
		const [recent] = await openSessions(1);
		await recent?.refresh();
		expect(recent?.percent).toBe("17%");

		advanceTo(5 * HOUR + MINUTE);
		const [late] = await openSessions(1);
		await late?.refresh();
		expect(late?.pi.row).toBe("claude claude-sonnet-4-5 · usage n/a");
	});

	test("falls back to the session's own copy when it can't be written", async () => {
		await rm(AGENT_DIR, { recursive: true });
		const endpoint = claudeEndpoint(17);
		const [session] = await openSessions(1);

		await session?.refresh();
		advanceTo(2 * MINUTE - 1);
		await session?.refresh();
		expect(session?.percent).toBe("17%");
		expect(endpoint.requests).toHaveLength(1);

		advanceTo(2 * MINUTE);
		await session?.refresh();
		expect(endpoint.requests).toHaveLength(2);
	});
});
