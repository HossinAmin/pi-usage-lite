/**
 * Provider usage in a dedicated row below Pi's editor. Each session renders its
 * own model name and countdowns from the same account-level readings.
 *
 * Add providers to USAGE_PROVIDERS. Only authentication, the request and the
 * conversion to display data belong in a provider, not caching or scheduling.
 */

import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import {
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rmdir,
	unlink,
	writeFile,
} from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS_ID = "usage";
const POLL_MS = 5_000;
const REFRESH_MS = 60_000;
/** How often an idle session confirms its login while the shared reading is still fresh. */
const LOGIN_CHECK_MS = 2 * REFRESH_MS;
const MAX_BACKOFF_MS = 15 * REFRESH_MS;
const MAX_AGE_MS = 5 * 60 * 60_000;
const MAX_CACHE_BYTES = 256 * 1024;
const CACHE_PATH = join(getAgentDir(), "usage-cache.json");

// ---------------------------------------------------------------------------
// Provider contract and display
// ---------------------------------------------------------------------------

interface UsageProvider {
	providerId: string;
	label: string;
	/** Optional aliases beyond the exact provider ID. */
	matches?(provider: string): boolean;
	refreshMs?: number;
	/**
	 * Set only if connect just reads local files or variables. Otherwise it may run
	 * a key command or renew a token, so the five-second timer avoids calling it.
	 */
	cheapConnect?: boolean;
	/** Resolve the current login. An absent login must never read a previous login's usage. */
	connect(ctx: ExtensionContext): Promise<UsageSource | undefined>;
}

interface UsageSource {
	/** Inputs for the shared key. Only their fingerprint goes on disk, never the inputs themselves. */
	identity: (string | undefined)[];
	/** If fetch rotates credentials, coordinate on their stable path, not the changing token. */
	credentialFile?: string;
	/** Set by the common layer while it holds the credential lock. Never rotate credentials without it. */
	mayRenew?: boolean;
	/** A rate limit on the preferred endpoint while a fallback works. Saved with the reading for all sessions. */
	primaryLimit?: Cooldown;
	/** Return only display data, never credentials, raw responses, or the model name. */
	fetch(this: UsageSource, previous: UsagePart[]): Promise<UsagePart[] | undefined>;
}

interface Cooldown {
	at: number;
	waitMs: number;
}

interface QuotaWindow {
	label: string;
	percent: number;
	/** Absolute time, so every reader can update the countdown locally. */
	resetAt?: number;
	hideAfterReset?: boolean;
}

/** Credit balances and other non-window values are plain text. */
type UsagePart = QuotaWindow | string;

function parts(...items: (UsagePart | undefined)[]): UsagePart[] {
	return items.filter((item): item is UsagePart => item !== undefined);
}

function quota(label: string, percent?: number, reset?: string | number | null): QuotaWindow | undefined {
	if (typeof percent !== "number" || !Number.isFinite(percent)) return undefined;
	const resetAt = typeof reset === "string" ? Date.parse(reset) : reset;
	return {
		label,
		percent: Math.round(percent),
		resetAt: resetAt != null && Number.isFinite(resetAt) ? resetAt : undefined,
	};
}

function fmtDuration(ms: number): string {
	if (!Number.isFinite(ms)) return "?";
	if (ms <= 0) return "now";
	const m = Math.floor(ms / 60000);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}h${m % 60}m`;
	const d = Math.floor(h / 24);
	return `${d}d${h % 24}h`;
}

function progressBar(percent: number, width = 8): string {
	const clamped = Math.max(0, Math.min(100, percent));
	const filled = Math.round((clamped / 100) * width);
	return `[${"█".repeat(filled)}${"░".repeat(width - filled)}]`;
}

function formatUsage(usage: UsagePart[]): string {
	const now = Date.now();
	return usage
		.map((part) => {
			if (typeof part === "string") return part;
			if (part.hideAfterReset && (!part.resetAt || part.resetAt <= now)) return undefined;
			const reset = part.resetAt === undefined ? "?" : fmtDuration(part.resetAt - now);
			return `${part.label} ${progressBar(part.percent)} ${part.percent}% ↻${reset}`;
		})
		.filter(Boolean)
		.join(" · ");
}

function fingerprint(...values: (string | undefined)[]): string {
	return createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 32);
}

/** Whether less than `ms` has passed since `at`. A clock moved backwards counts as elapsed. */
function within(at: number, ms: number): boolean {
	const age = Date.now() - at;
	return age >= 0 && age < ms;
}

// ---------------------------------------------------------------------------
// Shared storage and coordination
// ---------------------------------------------------------------------------

interface UsageEntry {
	/** Distinguish two attempts even if the clock hasn't advanced between them. */
	revision: string;
	triedAt: number;
	waitMs: number;
	failed?: boolean;
	fetchedAt: number;
	parts: UsagePart[];
	primaryLimit?: Cooldown;
}

type UsageStore = Record<string, UsageEntry>;
type RefreshMode = "poll" | "auto" | "force" | "all";

// One short lock for a read/merge/write, separate locks for slow requests. A
// stalled provider must not block readers or any other account's network I/O.
const LOCK_EXPIRY_MS = 60_000;
// The slowest request (a Claude renewal, then usage) takes about 40 seconds.
// Commands wait that long only for an owner known to be running.
const COMMAND_WAIT_MS = 15_000;
const COMMAND_LIVE_WAIT_MS = 45_000;
type Unlock = () => Promise<void>;

// A process ID only means something on one machine, boot and PID namespace. The
// agent directory can be shared with containers or other hosts, where a process
// that looks missing from here may well be running.
const processScope: Promise<string> = (async () => {
	try {
		if (process.platform !== "linux") return fingerprint(process.platform, hostname());
		return fingerprint(await readFile("/proc/sys/kernel/random/boot_id", "utf8"), await readlink("/proc/self/ns/pid"));
	} catch {
		return fingerprint(randomUUID()); // Matches no other process, so only the expiry applies.
	}
})();

/** True or false only if certain, undefined if the owner can't be checked from here. */
async function ownerAlive(owner?: string): Promise<boolean | undefined> {
	const [, scope, pid] = owner?.match(/^owner-([0-9a-f]{32})-([1-9]\d*)-/) ?? [];
	if (!pid || scope !== (await processScope)) return undefined;
	try {
		process.kill(Number(pid), 0); // Signal 0 only checks that the process exists.
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined;
	}
}

function notWritable(error: unknown): boolean {
	return ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "");
}

async function releaseLock(path: string, owner?: string): Promise<void> {
	// Remove only the exact owner observed. If another waiter already took over,
	// unlink fails, and rmdir can never remove a new holder's nonempty directory.
	if (owner) await unlink(join(path, owner));
	await rmdir(path);
}

/** Resolves to undefined if the lock stays taken, and throws if it can't be created at all. */
async function acquireLock(path: string, waitMs: number, liveWaitMs = waitMs): Promise<Unlock | undefined> {
	const owner = `owner-${await processScope}-${process.pid}-${randomUUID()}`;
	const startedAt = performance.now();
	while (true) {
		let alive: boolean | undefined;
		try {
			await mkdir(path, { mode: 0o700 });
			await writeFile(join(path, owner), "", { flag: "wx", mode: 0o600 });
			return () => releaseLock(path, owner).catch(() => {});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		try {
			// A process may have exited during a request, or even before creating its marker.
			const dir = await lstat(path);
			if (!dir.isDirectory()) return undefined;
			const [holder] = await readdir(path);
			if (holder && !holder.startsWith("owner-")) return undefined;
			const { mtimeMs } = holder ? await lstat(join(path, holder)) : dir;
			alive = await ownerAlive(holder);
			if (alive === false || Date.now() - mtimeMs >= LOCK_EXPIRY_MS) {
				await releaseLock(path, holder);
				continue;
			}
		} catch (error) {
			// A lock left in a directory that has become read-only can never be released.
			if (notWritable(error)) throw error;
			// Otherwise the owner changed while we were checking.
		}
		if (performance.now() - startedAt >= (alive ? liveWaitMs : waitMs)) return undefined;
		await sleep(25);
	}
}

/** Returns false, leaving the file alone, if `mayReplace` turns down the replacement at the last moment. */
async function writePrivateFile(path: string, contents: string, mayReplace?: () => Promise<boolean>): Promise<boolean> {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, contents, { flag: "wx", mode: 0o600 });
		if (mayReplace && !(await mayReplace())) {
			await unlink(temp);
			return false;
		}
		// Readers see either the old file or the complete new file, never half a write.
		await rename(temp, path);
		return true;
	} catch (error) {
		await unlink(temp).catch(() => {});
		throw error;
	}
}

// Per-account fallback for readings that can't be written to the shared file.
const local = new Map<string, UsageEntry>();

function validEntry(entry: UsageEntry): boolean {
	if (!entry || typeof entry.revision !== "string" || !Array.isArray(entry.parts)) return false;
	if (![entry.triedAt, entry.fetchedAt, entry.waitMs].every(Number.isFinite)) return false;
	const limit = entry.primaryLimit;
	if (limit && ![limit.at, limit.waitMs].every(Number.isFinite)) return false;
	const limitedUntil = limit ? limit.at + limit.waitMs : 0;
	if (Date.now() > Math.max(entry.triedAt + Math.max(MAX_AGE_MS, entry.waitMs), limitedUntil)) return false;
	return entry.parts.every((part) => {
		if (typeof part === "string") return true;
		if (typeof part?.label !== "string" || !Number.isFinite(part.percent)) return false;
		return part.resetAt === undefined || Number.isFinite(part.resetAt);
	});
}

async function readStore(): Promise<UsageStore> {
	let file: FileHandle | undefined;
	try {
		// Check and read the same file even if another session replaces it in between.
		file = await open(CACHE_PATH, "r");
		if ((await file.stat()).size > MAX_CACHE_BYTES) return {};
		const store = JSON.parse(await file.readFile("utf8")) as UsageStore;
		if (!store || typeof store !== "object" || Array.isArray(store)) return {};
		for (const [key, entry] of Object.entries(store)) {
			if (!validEntry(entry)) delete store[key];
		}
		return store;
	} catch (error) {
		if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error; // Never overwrite other accounts if the file couldn't be read.
	} finally {
		await file?.close();
	}
}

function serializeStore(store: UsageStore, updatedKey: string): string {
	const json = JSON.stringify(store);
	let bytes = Buffer.byteLength(json);
	if (bytes <= MAX_CACHE_BYTES) return json;

	// Only sort on overflow. Keep the new reading and drop the least recently
	// checked accounts first, without re-serializing the whole file per eviction.
	const oldest = Object.keys(store)
		.filter((key) => key !== updatedKey)
		.sort((a, b) => store[a].triedAt - store[b].triedAt);
	for (const key of oldest) {
		// Removing an entry also removes one comma since updatedKey always remains.
		bytes -= Buffer.byteLength(`${JSON.stringify(key)}:${JSON.stringify(store[key])},`);
		delete store[key];
		if (bytes <= MAX_CACHE_BYTES) return JSON.stringify(store);
	}
	// Let saveEntry keep this reading local rather than wiping the other accounts.
	throw new RangeError("Usage reading exceeds the shared cache size limit");
}

async function readEntry(key: string): Promise<UsageEntry | undefined> {
	const memory = local.get(key);
	const saved = await readStore().then((store) => store[key], () => undefined);
	return memory && (!saved || memory.triedAt >= saved.triedAt) ? memory : saved;
}

async function saveEntry(key: string, entry: UsageEntry, previous?: UsageEntry): Promise<UsageEntry> {
	let unlock: Unlock | undefined;
	try {
		unlock = await acquireLock(`${CACHE_PATH}.lock`, 2_000);
		if (!unlock) throw new Error("Usage store busy");
		// Re-read *inside* the write lock: another provider may have finished first.
		const store = await readStore();
		const current = store[key];
		// A suspended process can resume after its request lock has expired. Don't
		// let its late response overwrite an update made by the replacement owner.
		if (current && current.revision !== previous?.revision && current.triedAt >= (previous?.triedAt ?? 0)) {
			return current;
		}
		store[key] = entry;
		await writePrivateFile(CACHE_PATH, serializeStore(store, key));
		local.delete(key);
	} catch {
		local.set(key, entry);
	} finally {
		await unlock?.();
	}
	return entry;
}

/** The server asked for a pause, or an early retry has no chance of working. */
class RetryLater extends Error {
	readonly retryAfterMs: number;

	constructor(retryAfterMs: number) {
		super("Usage request must wait");
		this.retryAfterMs = retryAfterMs;
	}
}

/** Pauses of 5, 10, then 15 minutes, or longer if the server asks. */
function backoffMs(retryAfterMs: number, previousWaitMs = 0): number {
	const delay = Math.max(5 * REFRESH_MS, previousWaitMs * 2);
	return Math.max(Math.min(delay, MAX_BACKOFF_MS), retryAfterMs);
}

async function usageRequest(url: string | URL, init: RequestInit, timeoutMs = 10_000): Promise<Response> {
	const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
	if (response.status === 429) {
		const retry = response.headers.get("retry-after") ?? "";
		const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
		throw new RetryLater(Number.isFinite(ms) ? ms : 0);
	}
	return response;
}

async function requestUsage(source: UsageSource, previous?: UsageEntry, refreshMs = REFRESH_MS): Promise<UsageEntry> {
	const revision = randomUUID();
	let waitMs = REFRESH_MS;
	source.primaryLimit = previous?.primaryLimit;
	try {
		const usage = await source.fetch(previous?.parts ?? []);
		if (usage && formatUsage(usage)) {
			const now = Date.now();
			const { primaryLimit } = source;
			return { revision, triedAt: now, waitMs: refreshMs, fetchedAt: now, parts: usage, primaryLimit };
		}
	} catch (error) {
		if (error instanceof RetryLater) waitMs = backoffMs(error.retryAfterMs, previous?.waitMs);
	}
	// A manual request can bypass a cooldown but a failed one must not shorten it.
	const triedAt = Date.now();
	if (previous?.failed) waitMs = Math.max(waitMs, previous.triedAt + previous.waitMs - triedAt);
	return {
		revision,
		triedAt,
		waitMs,
		failed: true,
		fetchedAt: previous?.fetchedAt ?? 0,
		parts: previous?.parts ?? [],
		primaryLimit: source.primaryLimit,
	};
}

function stillFresh(entry?: UsageEntry): boolean {
	return entry !== undefined && within(entry.triedAt, entry.waitMs);
}

// Pi's lookups have no deadline of their own, and one that hangs must not block
// this provider forever. Its own token renewals give up after 15 seconds.
const CONNECT_TIMEOUT_MS = 30_000;
// Only tracks completion, so no credentials are kept here.
const connecting = new Map<string, Promise<void>>();

/** Resolve the login after any lookup already running for this provider, never alongside or instead of it. */
async function connectTo(provider: UsageProvider, ctx: ExtensionContext): Promise<UsageSource | undefined> {
	const previous = connecting.get(provider.providerId);
	const lookup = (async () => {
		await previous;
		const timer = new AbortController();
		const timeout = sleep(CONNECT_TIMEOUT_MS, undefined, { ref: false, signal: timer.signal }).then(() => {
			throw new Error("Login lookup timed out");
		});
		try {
			return await Promise.race([provider.connect(ctx), timeout]);
		} finally {
			timer.abort();
		}
	})();
	const settled = lookup.then(() => {}, () => {});
	connecting.set(provider.providerId, settled);
	try {
		return await lookup;
	} finally {
		if (connecting.get(provider.providerId) === settled) connecting.delete(provider.providerId);
	}
}

interface SyncResult {
	/** The verified account, as an opaque store key. Absent when signed out or if the login just changed. */
	key?: string;
	entry?: UsageEntry;
	login: "ok" | "missing" | "error" | "changed";
	/** Another session is already requesting this account. */
	busy?: boolean;
}

async function syncUsage(
	provider: UsageProvider,
	ctx: ExtensionContext,
	mode: Exclude<RefreshMode, "poll">,
): Promise<SyncResult> {
	const keyFor = (source: UsageSource) => `${provider.providerId}:${fingerprint(...source.identity)}`;
	let source: UsageSource | undefined;
	try {
		source = await connectTo(provider, ctx);
	} catch {
		// This leaves us without a verified account, just like logout.
		return { login: "error" };
	}
	if (!source) return { login: "missing" };
	const key = keyFor(source);
	const initial = await readEntry(key);
	if (mode !== "force" && stillFresh(initial)) return { login: "ok", key, entry: initial };

	const { credentialFile } = source;
	const accountLock = `${CACHE_PATH}.${fingerprint(key)}.lock`;
	const credentialLock = credentialFile && `${credentialFile}.usage.lock`;
	const waits: [number, number] = mode === "auto" ? [0, 0] : [COMMAND_WAIT_MS, COMMAND_LIVE_WAIT_MS];
	let unlock: Unlock | undefined;
	let mayRenew = false;
	// A read-only login can still be used until it expires, just not renewed. If
	// the agent directory isn't writable either, this session has to work alone.
	for (const path of credentialLock ? [credentialLock, accountLock] : [accountLock]) {
		try {
			unlock = await acquireLock(path, ...waits);
		} catch {
			continue;
		}
		if (!unlock) {
			// Idle sessions will see the result on their next tick. Commands must not
			// report a cached reading as a successful request after timing out.
			const entry = mode === "auto" || !initial ? initial : { ...initial, failed: true };
			return { login: "ok", key, entry, busy: true };
		}
		mayRenew = path === credentialLock;
		break;
	}
	try {
		const reconnect = () => connectTo(provider, ctx).catch(() => undefined);
		if (credentialFile) {
			// A different session may have renewed the login while we waited.
			source = await reconnect();
			if (source?.credentialFile !== credentialFile) return { login: "changed" };
		}
		source.mayRenew = mayRenew;
		const latest = await readEntry(keyFor(source));
		// /usage skips the TTL, but shares an attempt completed while waiting.
		if (mode === "force" ? latest && latest.revision !== initial?.revision : stillFresh(latest)) {
			return { login: "ok", key: keyFor(source), entry: latest };
		}
		const entry = await requestUsage(source, latest, provider.refreshMs);
		// Other clients don't use our lock. Don't publish or display an old login's
		// reading if the credentials changed while the request was in flight.
		if (credentialFile) {
			const current = await reconnect();
			if (current?.credentialFile !== credentialFile || keyFor(current) !== keyFor(source)) return { login: "changed" };
		}
		return { login: "ok", key: keyFor(source), entry: await saveEntry(keyFor(source), entry, latest) };
	} finally {
		await unlock?.();
	}
}

// ---------------------------------------------------------------------------
// Kimi for Coding
// ---------------------------------------------------------------------------

interface KimiQuotaDetail {
	limit?: string;
	used?: string;
	resetTime?: string;
}

interface KimiRatioWindow {
	used_ratio?: number;
	reset_time?: string;
}

interface KimiUsagesResponse {
	usage?: KimiQuotaDetail;
	limits?: Array<{
		window?: { duration?: number; timeUnit?: string };
		detail?: KimiQuotaDetail;
	}>;
	usages?: { limit_5h?: KimiRatioWindow; limit_7d?: KimiRatioWindow };
}

function parseKimiCount(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Number(value.replace(/,/g, ""));
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function kimiWindow(label: string, ratio?: KimiRatioWindow, detail?: KimiQuotaDetail): QuotaWindow | undefined {
	if (typeof ratio?.used_ratio === "number" && Number.isFinite(ratio.used_ratio)) {
		return quota(label, ratio.used_ratio * 100, ratio.reset_time);
	}
	const used = parseKimiCount(detail?.used);
	const limit = parseKimiCount(detail?.limit);
	if (used === undefined || limit === undefined || limit <= 0) return undefined;
	return quota(label, (used / limit) * 100, detail?.resetTime);
}

// Find the 5-hour session window by its duration instead of assuming limits[0].
function kimiSessionDetail(limits: KimiUsagesResponse["limits"]): KimiQuotaDetail | undefined {
	if (!limits?.length) return undefined;
	const session = limits.find(({ window }) => {
		const duration = window?.duration;
		const unit = window?.timeUnit ?? "";
		if (typeof duration !== "number") return false;
		if (/MINUTE/i.test(unit)) return duration >= 4 * 60 && duration <= 6 * 60;
		if (/HOUR/i.test(unit)) return duration >= 4 && duration <= 6;
		return false;
	});
	return (session ?? limits[0])?.detail;
}

const kimiCoding: UsageProvider = {
	providerId: "kimi-coding",
	label: "kimi",
	matches: (provider) => /kimi/i.test(provider),
	async connect(ctx) {
		const auth = (await ctx.modelRegistry.getProviderAuth(this.providerId))?.auth;
		const headers = auth?.headers ?? {};
		const authorization = Object.entries(headers).find(([name]) => name.toLowerCase() === "authorization")?.[1];
		if (!auth?.apiKey && !authorization) return undefined;
		const base = (auth?.baseUrl ?? "https://api.kimi.com/coding").replace(/\/+$/, "");
		const bearer = authorization || `Bearer ${auth?.apiKey}`;
		return {
			// Pi stores no account ID for Kimi, so a renewed token counts as a new login.
			identity: [base, bearer],
			async fetch(previous) {
				const res = await usageRequest(`${base}/v1/usages`, {
					headers: { "User-Agent": "KimiCLI/1.5", ...headers, ...(authorization ? {} : { Authorization: bearer }) },
				});
				if (!res.ok) return undefined;
				const data = (await res.json()) as KimiUsagesResponse;
				const weekly = kimiWindow("wk", data.usages?.limit_7d, data.usage);
				let session = kimiWindow("5h", data.usages?.limit_5h, kimiSessionDetail(data.limits));
				// The session can briefly disappear around resets. Reuse only this login's
				// unexpired window, including when another Pi session saw it last.
				if (!session && weekly) {
					session = previous.find((part): part is QuotaWindow => typeof part !== "string" && part.label === "5h");
				}
				const active = session?.resetAt && session.resetAt > Date.now() ? session : undefined;
				return parts(active ? { ...active, hideAfterReset: true } : undefined, weekly);
			},
		};
	},
};

// ---------------------------------------------------------------------------
// OpenAI Codex
// ---------------------------------------------------------------------------

interface CodexUsageWindow {
	used_percent?: number;
	limit_window_seconds?: number;
	reset_after_seconds?: number;
	reset_at?: number;
}

interface CodexUsageResponse {
	rate_limit?: {
		primary_window?: CodexUsageWindow | null;
		secondary_window?: CodexUsageWindow | null;
	};
}

function codexWindowLabel(seconds?: number): string {
	if (seconds == null) return "limit";
	if (seconds >= 6 * 24 * 60 * 60) return "wk";
	if (seconds >= 20 * 60 * 60 && seconds <= 28 * 60 * 60) return "day";
	if (seconds >= 4 * 60 * 60 && seconds <= 6 * 60 * 60) return "5h";
	const hours = Math.round(seconds / 3600);
	return hours >= 24 && hours % 24 === 0 ? `${hours / 24}d` : `${hours}h`;
}

function codexWindow(window: CodexUsageWindow | null | undefined): QuotaWindow | undefined {
	if (!window) return undefined;
	const resetAt = typeof window.reset_after_seconds === "number"
		? Date.now() + window.reset_after_seconds * 1000
		: typeof window.reset_at === "number" ? window.reset_at * 1000 : undefined;
	return quota(codexWindowLabel(window.limit_window_seconds), window.used_percent, resetAt);
}

function codexAccount(token: string): { accountId: string; memberId?: string } | undefined {
	try {
		const payload = token.split(".")[1];
		if (!payload) return undefined;
		const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
			sub?: string;
			"https://api.openai.com/auth"?: { chatgpt_account_id?: string; chatgpt_user_id?: string; user_id?: string };
		};
		const auth = claims["https://api.openai.com/auth"];
		const accountId = auth?.chatgpt_account_id;
		if (typeof accountId !== "string" || !accountId) return undefined;
		const memberId = [auth.chatgpt_user_id, auth.user_id, claims.sub].find((id) => typeof id === "string" && id);
		return { accountId, memberId };
	} catch {
		return undefined;
	}
}

const openaiCodex: UsageProvider = {
	providerId: "openai-codex",
	label: "codex",
	async connect(ctx) {
		const auth = (await ctx.modelRegistry.getProviderAuth(this.providerId))?.auth;
		const token = auth?.apiKey;
		const account = token ? codexAccount(token) : undefined;
		if (!token || !account) return undefined;
		const base = (auth.baseUrl ?? "https://chatgpt.com/backend-api").replace(/\/+$/, "");
		return {
			// Multiple members can share a workspace ID. Without a stable member
			// claim, scope the fingerprint to this token rather than the whole team.
			identity: [base, account.accountId, account.memberId ?? token],
			async fetch() {
				const res = await usageRequest(`${base}/wham/usage`, {
					headers: {
						...auth.headers,
						Authorization: `Bearer ${token}`,
						"chatgpt-account-id": account.accountId,
						originator: "pi",
						"User-Agent": "pi",
					},
				});
				if (!res.ok) return undefined;
				const data = (await res.json()) as CodexUsageResponse;
				return parts(codexWindow(data.rate_limit?.primary_window), codexWindow(data.rate_limit?.secondary_window));
			},
		};
	},
};

// ---------------------------------------------------------------------------
// Claude Code Bridge
// ---------------------------------------------------------------------------

interface ClaudeCodeCredentials {
	claudeAiOauth?: {
		accessToken?: string;
		refreshToken?: string;
		expiresAt?: number;
		scopes?: string[];
	};
}

interface ClaudeUsageWindow {
	utilization?: number;
	resets_at?: string | null;
}

interface ClaudeUsageResponse {
	five_hour?: ClaudeUsageWindow | null;
	seven_day?: ClaudeUsageWindow | null;
	seven_day_opus?: ClaudeUsageWindow | null;
	seven_day_sonnet?: ClaudeUsageWindow | null;
	extra_usage?: {
		is_enabled?: boolean;
		used_credits?: number | null;
		monthly_limit?: number | null;
		currency?: string | null;
	};
}

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CLAUDE_USER_AGENT = "claude-cli/2.1.292 (external, cli)";
const CLAUDE_REFRESH_SKEW_MS = 5 * 60_000;

function claudeCredentialsPath(): string {
	const configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
	return join(configDir, ".credentials.json");
}

interface ClaudeLoginFile {
	path: string;
	contents: string;
	credentials: ClaudeCodeCredentials;
}

async function readClaudeCredentials(): Promise<ClaudeLoginFile | undefined> {
	try {
		// Lock and replace the target, never a symlink pointing to it.
		const path = await realpath(claudeCredentialsPath());
		const contents = await readFile(path, "utf8");
		return { path, contents, credentials: JSON.parse(contents) as ClaudeCodeCredentials };
	} catch {
		return undefined;
	}
}

interface RenewedTokens {
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
}

/**
 * Swap in renewed tokens if this is still the same login. Claude Code writes to
 * the file without our lock: it may log out, switch accounts, renew the token
 * itself, or update unrelated entries, which have to survive.
 */
async function saveClaudeTokens(file: ClaudeLoginFile, renewed: RenewedTokens): Promise<boolean> {
	const before = file.credentials.claudeAiOauth;
	for (let attempt = 0; attempt < 10; attempt++) {
		if (attempt) await sleep(25);
		const latest = await readClaudeCredentials();
		if (!latest) continue; // Either logged out or caught halfway through a write.
		const oauth = latest.credentials?.claudeAiOauth;
		if (latest.path !== file.path) return false;
		if (oauth?.accessToken !== before?.accessToken || oauth?.refreshToken !== before?.refreshToken) return false;
		const contents = JSON.stringify({ ...latest.credentials, claudeAiOauth: { ...oauth, ...renewed } });
		// Recheck just before the atomic rename. If anything changed, merge again.
		const saved = await writePrivateFile(file.path, contents, async () => {
			const current = await readClaudeCredentials();
			return current?.path === latest.path && current.contents === latest.contents;
		});
		if (saved) return true;
	}
	return false;
}

async function refreshClaudeAccessToken(file: ClaudeLoginFile): Promise<string | undefined> {
	const oauth = file.credentials.claudeAiOauth;
	if (!oauth?.refreshToken) return undefined;
	try {
		const res = await usageRequest(CLAUDE_TOKEN_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				"User-Agent": CLAUDE_USER_AGENT,
			},
			body: JSON.stringify({
				grant_type: "refresh_token",
				refresh_token: oauth.refreshToken,
				client_id: CLAUDE_CLIENT_ID,
				...(oauth.scopes?.length ? { scope: oauth.scopes.join(" ") } : {}),
			}),
		}, 30_000);
		// A rejected refresh token stays rejected. Signing in again changes the
		// account key, so this pause never delays a new login.
		if ([400, 401, 403].includes(res.status)) throw new RetryLater(MAX_BACKOFF_MS);
		if (!res.ok) return undefined;
		const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
		if (typeof data.access_token !== "string" || typeof data.refresh_token !== "string") return undefined;
		if (typeof data.expires_in !== "number") return undefined;

		// Refresh tokens rotate, so persist the new pair like Claude Code does.
		const saved = await saveClaudeTokens(file, {
			accessToken: data.access_token,
			refreshToken: data.refresh_token,
			expiresAt: Date.now() + data.expires_in * 1000,
		});
		return saved ? data.access_token : undefined;
	} catch (error) {
		if (error instanceof RetryLater) throw error;
		return undefined;
	}
}

function currentClaudeToken(credentials: ClaudeCodeCredentials | undefined, skewMs: number): string | undefined {
	const oauth = credentials?.claudeAiOauth;
	if (typeof oauth?.expiresAt === "number" && oauth.expiresAt - Date.now() <= skewMs) return undefined;
	return oauth?.accessToken;
}

function claudeWindow(label: string, window?: ClaudeUsageWindow | null): QuotaWindow | undefined {
	return quota(label, window?.utilization, window?.resets_at);
}

function claudeExtra(extra: ClaudeUsageResponse["extra_usage"]): string | undefined {
	if (!extra?.is_enabled) return undefined;
	const { used_credits: used, monthly_limit: limit } = extra;
	const currency = extra.currency && /^[a-z]{3}$/i.test(extra.currency) ? extra.currency : "USD";
	return typeof used === "number" && typeof limit === "number"
		? `extra ${used.toFixed(2)}/${limit.toFixed(2)} ${currency}`
		: "extra enabled";
}

const claudeCodeBridge: UsageProvider = {
	providerId: "claude-bridge",
	label: "claude",
	refreshMs: 2 * REFRESH_MS,
	cheapConnect: true,
	async connect() {
		const envToken = process.env.CLAUDE_CODE_OAUTH_TOKEN || undefined;
		const file = envToken ? undefined : await readClaudeCredentials();
		const login = envToken ?? file?.credentials?.claudeAiOauth?.accessToken;
		if (!login) return undefined;
		return {
			// The login file holds no account ID, and its path outlives account
			// switches. A token renewed by Claude Code therefore counts as a new login.
			identity: [login],
			credentialFile: file?.path,
			async fetch() {
				// Renew early, but use a login that can't be renewed until it expires.
				let token = envToken ?? currentClaudeToken(file?.credentials, this.mayRenew ? CLAUDE_REFRESH_SKEW_MS : 0);
				if (!token && file && this.mayRenew) {
					token = await refreshClaudeAccessToken(file);
					if (token) this.identity = [token];
				}
				if (!token) return undefined;
				const res = await usageRequest(CLAUDE_USAGE_URL, {
					headers: {
						Accept: "application/json",
						Authorization: `Bearer ${token}`,
						"anthropic-beta": "oauth-2025-04-20",
						"User-Agent": "claude-code/usage-extension",
					},
				});
				if (!res.ok) return undefined;
				const data = (await res.json()) as ClaudeUsageResponse;
				return parts(
					claudeWindow("5h", data.five_hour),
					claudeWindow("wk", data.seven_day),
					claudeWindow("opus", data.seven_day_opus),
					claudeWindow("sonnet", data.seven_day_sonnet),
					claudeExtra(data.extra_usage),
				);
			},
		};
	},
};

// ---------------------------------------------------------------------------
// OpenCode Zen
// ---------------------------------------------------------------------------

interface ZenDashboardConfig {
	workspaceId: string;
	authCookie: string;
	serverId?: string;
	serverInstance?: string;
}

interface ZenCreditsResponse {
	data?: {
		total_credits?: number;
		used_credits?: number;
		remaining_credits?: number;
	};
}

const ZEN_CONFIG_PATH = join(getAgentDir(), "usage-zen.json");
const ZEN_SERVER_ID = "c83b78a614689c38ebee981f9b39a8b377716db85c1fd7dbab604adc02d3313d";
const ZEN_SERVER_INSTANCE = "server-fn:2";
const ZEN_USER_AGENT =
	"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";

async function loadZenConfig(): Promise<ZenDashboardConfig | undefined> {
	const envWorkspace = process.env.OPENCODE_ZEN_WORKSPACE_ID;
	const envCookie = process.env.OPENCODE_ZEN_AUTH_COOKIE;
	if (envWorkspace && envCookie) return { workspaceId: envWorkspace, authCookie: envCookie };
	try {
		const config = JSON.parse(await readFile(ZEN_CONFIG_PATH, "utf8")) as Partial<ZenDashboardConfig>;
		if (typeof config.workspaceId !== "string" || typeof config.authCookie !== "string") return undefined;
		return config as ZenDashboardConfig;
	} catch {
		return undefined;
	}
}

function zenCookieHeader(cookie: string): string {
	return cookie.trim().startsWith("auth=") ? cookie.trim() : `auth=${cookie.trim()}`;
}

function microCentsToDollars(value: number): number {
	return value / 100_000_000;
}

function parseZenDashboardResponse(body: string): string | undefined {
	const balance = body.match(/\bbalance:\s*(-?\d+)/)?.[1];
	if (balance == null) return undefined;
	const parts = [`balance $${microCentsToDollars(Number(balance)).toFixed(2)}`];
	const monthlyUsage = body.match(/\bmonthlyUsage:\s*(-?\d+)/)?.[1];
	if (monthlyUsage != null) parts.push(`mo $${microCentsToDollars(Number(monthlyUsage)).toFixed(2)}`);
	const reload = body.match(/\breload:\s*(true|false|null)/)?.[1];
	const reloadAmount = body.match(/\breloadAmount:\s*(\d+(?:\.\d+)?)/)?.[1];
	const reloadTrigger = body.match(/\breloadTrigger:\s*(\d+(?:\.\d+)?)/)?.[1];
	if (reload === "true" && reloadAmount && reloadTrigger) {
		parts.push(`auto $${reloadAmount} @ $${reloadTrigger}`);
	}
	return parts.join(" · ");
}

async function fetchZenDashboard(config: ZenDashboardConfig): Promise<string | undefined> {
	const serverId = config.serverId ?? ZEN_SERVER_ID;
	const serverInstance = config.serverInstance ?? ZEN_SERVER_INSTANCE;
	const args = JSON.stringify({
		t: { t: 9, i: 0, l: 1, a: [{ t: 1, s: config.workspaceId }], o: 0 },
		f: 31,
		m: [],
	});
	const headers = {
		Accept: "*/*",
		Cookie: zenCookieHeader(config.authCookie),
		Referer: `https://opencode.ai/workspace/${config.workspaceId}`,
		"User-Agent": ZEN_USER_AGENT,
		"x-server-id": serverId,
		"x-server-instance": serverInstance,
	};

	const endpoint = new URL("https://opencode.ai/_server");
	endpoint.searchParams.set("id", serverId);
	endpoint.searchParams.set("args", args);
	const direct = await usageRequest(endpoint, { headers });
	if (direct.ok) {
		const usage = parseZenDashboardResponse(await direct.text());
		if (usage) return usage;
	}

	// The server-function hash can change after a Zen deployment. The workspace
	// page is slower but exposes the same billing object in its SSR hydration.
	const page = await usageRequest(`https://opencode.ai/workspace/${encodeURIComponent(config.workspaceId)}`, {
		headers: {
			Accept: "text/html",
			Cookie: zenCookieHeader(config.authCookie),
			"User-Agent": ZEN_USER_AGENT,
		},
	});
	return page.ok ? parseZenDashboardResponse(await page.text()) : undefined;
}

let zenDashboardOnly: string | undefined;

async function fetchZenCreditsApi(apiKey: string, account: string): Promise<string | undefined> {
	const res = await usageRequest("https://api.opencode.ai/v1/credits", {
		headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
	});
	if (!res.ok) return undefined;
	if (!(res.headers.get("content-type") ?? "").toLowerCase().includes("json")) {
		zenDashboardOnly = account;
		return undefined;
	}
	const data = ((await res.json()) as ZenCreditsResponse).data;
	if (typeof data?.total_credits !== "number" || typeof data.used_credits !== "number") return undefined;
	const total = data.total_credits;
	const used = data.used_credits;
	const remaining = typeof data.remaining_credits === "number" ? data.remaining_credits : total - used;
	const percent = total > 0 ? Math.round((used / total) * 100) : 0;
	return `${remaining.toFixed(2)}/${total.toFixed(2)} credits · ${percent}% used`;
}

const openCodeZen: UsageProvider = {
	providerId: "opencode",
	label: "zen",
	async connect(ctx) {
		const apiKey = (await ctx.modelRegistry.getProviderAuth(this.providerId))?.auth?.apiKey;
		const config = await loadZenConfig();
		if (!apiKey && !config) return undefined;
		return {
			identity: [apiKey, config?.workspaceId, config?.authCookie],
			async fetch() {
				const account = fingerprint(...this.identity);
				if (!config) {
					const official = apiKey && (await fetchZenCreditsApi(apiKey, account));
					return official ? [official] : undefined;
				}
				// While the credits API is rate limited, use only the dashboard.
				let limit = this.primaryLimit;
				if (!limit || !within(limit.at, limit.waitMs)) {
					try {
						const official =
							apiKey && zenDashboardOnly !== account ? await fetchZenCreditsApi(apiKey, account) : undefined;
						limit = this.primaryLimit = undefined;
						if (official) return [official];
					} catch (error) {
						if (!(error instanceof RetryLater)) throw error;
						limit = this.primaryLimit = { at: Date.now(), waitMs: backoffMs(error.retryAfterMs, limit?.waitMs) };
					}
				}
				let retryAfterMs = 0;
				try {
					const usage = await fetchZenDashboard(config);
					if (usage || !limit) return parts(usage);
				} catch (error) {
					if (!limit) throw error;
					if (error instanceof RetryLater) retryAfterMs = error.retryAfterMs;
				}
				// Both failed, so pause this account at least as long as the credits API asked.
				throw new RetryLater(Math.max(retryAfterMs, limit.at + limit.waitMs - Date.now()));
			},
		};
	},
};

const USAGE_PROVIDERS: UsageProvider[] = [kimiCoding, openaiCodex, claudeCodeBridge, openCodeZen];

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

function handlerFor(ctx: ExtensionContext): UsageProvider | undefined {
	const provider = ctx.model?.provider;
	if (!provider) return undefined;
	return USAGE_PROVIDERS.find((p) => p.providerId === provider) ?? USAGE_PROVIDERS.find((p) => p.matches?.(provider));
}

function usageText(entry?: UsageEntry): string | undefined {
	if (!entry || Date.now() - entry.fetchedAt > MAX_AGE_MS) return undefined;
	return formatUsage(entry.parts) || undefined;
}

/** What the timer remembers between ticks. Holds an opaque store key, never credentials. */
interface PollState {
	handler: UsageProvider;
	key?: string;
	checkedAt: number;
	/** Pause before the next login lookup when there is no fresh reading to show. */
	retryMs: number;
	errors: number;
}

function nextPollState(handler: UsageProvider, result: SyncResult, previous?: PollState): PollState {
	const errors = result.login === "error" ? (previous?.handler === handler ? previous.errors : 0) + 1 : 0;
	let retryMs = 0;
	if (errors) retryMs = Math.min(REFRESH_MS * 2 ** (errors - 1), MAX_BACKOFF_MS);
	else if (result.login === "missing") retryMs = REFRESH_MS;
	// The other session's reading appears in the store. Look up the login again
	// only if that takes unusually long, for example because the session died.
	else if (result.busy) retryMs = REFRESH_MS / 2;
	return { handler, key: result.key, checkedAt: Date.now(), retryMs, errors };
}

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | undefined;
	let row: string | undefined;
	let stopped = false;
	let selection = 0;
	let poll: PollState | undefined;
	let pending: { selection: number; handler: UsageProvider; done: Promise<UsageEntry | undefined> } | undefined;
	let started = 0;
	let applied = 0;

	function showRow(ctx: ExtensionContext, line: string | undefined): void {
		if (line === row) return;
		ctx.ui.setWidget(STATUS_ID, line === undefined ? undefined : [line], { placement: "belowEditor" });
		row = line;
	}

	/** The shared reading, if the timer has no reason yet to look up the login again. */
	async function pollStore(handler: UsageProvider): Promise<{ entry?: UsageEntry } | undefined> {
		if (handler.cheapConnect || poll?.handler !== handler) return undefined;
		const { key, checkedAt, retryMs } = poll;
		const entry = key ? await readEntry(key) : undefined;
		return within(checkedAt, stillFresh(entry) ? LOGIN_CHECK_MS : retryMs) ? { entry } : undefined;
	}

	/** Refresh the active provider's row. Returns the reading even if the row has moved on since. */
	async function refresh(ctx: ExtensionContext, mode: RefreshMode = "auto"): Promise<UsageEntry | undefined> {
		if (stopped || !ctx.hasUI) return undefined;
		const handler = handlerFor(ctx);
		if (!handler) {
			showRow(ctx, undefined);
			return undefined;
		}
		// Automatic refreshes join the one already running. Commands never do, since
		// the login may have changed after it started.
		const automatic = mode === "poll" || mode === "auto";
		if (automatic && pending?.selection === selection && pending.handler === handler) return pending.done;
		const current = { selection, handler, done: update(ctx, handler, mode) };
		pending = current;
		try {
			return await current.done;
		} finally {
			if (pending === current) pending = undefined;
		}
	}

	async function update(
		ctx: ExtensionContext,
		handler: UsageProvider,
		mode: RefreshMode,
	): Promise<UsageEntry | undefined> {
		const selected = selection;
		const order = ++started;
		try {
			const stored = mode === "poll" ? await pollStore(handler) : undefined;
			const result = stored ? undefined : await syncUsage(handler, ctx, mode === "poll" ? "auto" : mode);
			const entry = stored ? stored.entry : result?.entry;
			// The new selection can use the same provider with a different account. So
			// can a refresh that started later but finished first. Keep their row.
			if (stopped || selected !== selection || order < applied || handlerFor(ctx) !== handler) return entry;
			applied = order;
			if (result) poll = nextPollState(handler, result, poll);
			const line = `${handler.label} ${ctx.model?.id ?? ""} · ${usageText(entry) ?? "usage n/a"}`;
			showRow(ctx, ctx.ui.theme.fg("dim", line));
			return entry;
		} catch {
			return undefined;
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		stopped = false;
		if (timer) clearInterval(timer);
		if (!ctx.hasUI) return;
		timer = setInterval(() => refresh(ctx, "poll"), POLL_MS);
		await refresh(ctx);
	});

	pi.on("session_shutdown", async () => {
		stopped = true;
		selection++;
		if (timer) clearInterval(timer);
		timer = undefined;
		row = undefined;
		poll = undefined;
	});

	pi.on("agent_settled", async (_event, ctx) => {
		await refresh(ctx);
	});

	pi.on("model_select", async (_event, ctx) => {
		selection++;
		await refresh(ctx);
	});

	pi.registerCommand("usage", {
		description: "Request fresh usage for the selected provider",
		handler: async (_args, ctx) => {
			const handler = handlerFor(ctx);
			if (!handler) {
				ctx.ui.notify("Usage is not available for this model", "warning");
				return;
			}
			const selected = selection;
			const entry = await refresh(ctx, "force");
			const sameSelection = selected === selection && handlerFor(ctx) === handler;
			if (sameSelection && !entry?.failed && usageText(entry)) {
				ctx.ui.notify("Usage refreshed", "info");
			} else {
				ctx.ui.notify("Could not refresh usage", "warning");
			}
		},
	});

	pi.registerCommand("usage-all", {
		description: "Show usage for all connected plans",
		handler: async (_args, ctx) => {
			// The active provider's result also updates its row and the timer's account.
			const active = ctx.hasUI ? handlerFor(ctx) : undefined;
			const results = await Promise.all(
				USAGE_PROVIDERS.map(async (handler) => {
					try {
						const entry =
							handler === active ? await refresh(ctx, "all") : (await syncUsage(handler, ctx, "all")).entry;
						// A failed request may retain a previous reading for the row only.
						const usage = !entry?.failed && usageText(entry);
						return usage ? `${handler.label}: ${usage}` : undefined;
					} catch {
						return undefined;
					}
				}),
			);
			const connected = results.filter((result): result is string => result !== undefined);
			if (connected.length === 0) {
				ctx.ui.notify("No supported usage plans are connected", "warning");
				return;
			}
			ctx.ui.notify(connected.join("\n"), "info");
		},
	});
}
