import { afterEach, beforeEach, setSystemTime } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdirSync, rmSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AGENT_DIR, CLAUDE_CONFIG_DIR, blockedFetch } from "./setup.ts";

export { AGENT_DIR, CLAUDE_CONFIG_DIR };

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Every test starts at this instant, so reset countdowns are deterministic. */
export const NOW = new Date("2026-01-01T00:00:00.000Z");

/** ISO timestamp `ms` after NOW. */
export function inFuture(ms: number): string {
	return new Date(NOW.getTime() + ms).toISOString();
}

/** Move the clock to `ms` after NOW. */
export function advanceTo(ms: number): void {
	setSystemTime(new Date(NOW.getTime() + ms));
}

const TEST_ENV_KEYS = ["CLAUDE_CODE_OAUTH_TOKEN", "OPENCODE_ZEN_WORKSPACE_ID", "OPENCODE_ZEN_AUTH_COOKIE"];

/** Freeze the clock and reset credentials, env, and fetch around every test in the calling file. */
export function useTestEnvironment(): void {
	beforeEach(() => {
		setSystemTime(NOW);
		for (const dir of [AGENT_DIR, CLAUDE_CONFIG_DIR]) {
			rmSync(dir, { recursive: true, force: true });
			mkdirSync(dir, { recursive: true });
		}
	});
	afterEach(() => {
		setSystemTime();
		globalThis.fetch = blockedFetch;
		for (const key of TEST_ENV_KEYS) delete process.env[key];
	});
}

// ---------------------------------------------------------------------------
// Fake Pi
// ---------------------------------------------------------------------------

type EventHandler = (event: unknown, ctx: ExtensionContext) => Promise<void> | void;
type CommandHandler = (args: string, ctx: ExtensionContext) => Promise<void> | void;

let loads = 0;

/**
 * Load a fresh copy of the extension and register it with a fake Pi.
 * A new module instance simulates a separate process. Only the sandboxed
 * files are shared between sessions, not their in-memory fallback state.
 */
export async function loadExtension() {
	const extensionModule = (await import(`../src/index.ts?load=${++loads}`)) as typeof import("../src/index.ts");
	const events = new Map<string, EventHandler>();
	const commands = new Map<string, CommandHandler>();
	const pi = {
		on(event: string, handler: EventHandler) {
			events.set(event, handler);
		},
		registerCommand(name: string, options: { handler: CommandHandler }) {
			commands.set(name, options.handler);
		},
	};
	extensionModule.default(pi as unknown as ExtensionAPI);

	return {
		events,
		commands,
		async emit(event: string, ctx: ExtensionContext): Promise<void> {
			const handler = events.get(event);
			if (!handler) throw new Error(`No handler registered for ${event}`);
			await handler({}, ctx);
		},
		async command(name: string, ctx: ExtensionContext): Promise<void> {
			const handler = commands.get(name);
			if (!handler) throw new Error(`No command registered as /${name}`);
			await handler("", ctx);
		},
	};
}

/** An unsigned JWT shaped like ChatGPT's access token. */
export function codexToken(accountId?: string, userId?: string): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const claims = accountId
		? { "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_user_id: userId } }
		: {};
	return `${encode({ alg: "none" })}.${encode(claims)}.sig`;
}

export interface ProviderAuth {
	apiKey?: string;
	headers?: Record<string, string>;
	baseUrl?: string;
}

export interface ContextOptions {
	provider?: string;
	model?: string;
	auth?: Record<string, ProviderAuth>;
	hasUI?: boolean;
}

export interface WidgetCall {
	key: string;
	lines: string[] | undefined;
	placement?: string;
}

/** A fake ExtensionContext that records widget and notification calls. */
export function createContext(options: ContextOptions = {}) {
	const widgets: WidgetCall[] = [];
	const notifications: Array<{ message: string; type?: string }> = [];
	let model = options.provider ? { provider: options.provider, id: options.model ?? "test-model" } : undefined;

	const ctx = {
		hasUI: options.hasUI ?? true,
		get model() {
			return model;
		},
		modelRegistry: {
			async getProviderAuth(provider: string) {
				const auth = options.auth?.[provider];
				return auth ? { auth } : undefined;
			},
		},
		ui: {
			setWidget(key: string, lines: string[] | undefined, widgetOptions?: { placement?: string }) {
				widgets.push({ key, lines, placement: widgetOptions?.placement });
			},
			notify(message: string, type?: string) {
				notifications.push({ message, type });
			},
			theme: { fg: (_color: string, text: string) => text },
		},
	};

	return {
		ctx: ctx as unknown as ExtensionContext,
		widgets,
		notifications,
		/** The usage row currently on screen, or undefined while hidden. */
		get row(): string | undefined {
			return widgets.at(-1)?.lines?.[0];
		},
		selectModel(provider: string, id = "test-model") {
			model = { provider, id };
		},
	};
}

// ---------------------------------------------------------------------------
// Fake network
// ---------------------------------------------------------------------------

export type Route = (request: Request) => Response | Promise<Response>;

export function json(body: unknown, init: ResponseInit = {}): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		...init,
		headers: { "content-type": "application/json", ...init.headers },
	});
}

export function text(body: string, init: ResponseInit = {}): Response {
	return new Response(body, { status: 200, ...init, headers: { "content-type": "text/html", ...init.headers } });
}

/**
 * Route fetch by `origin + pathname`. Unknown URLs get a 404 so nothing reaches
 * the network. Returns the list of requests made, for assertions.
 */
export function mockFetch(routes: Record<string, Route>): Request[] {
	const requests: Request[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const request = new Request(input, init);
		requests.push(request.clone());
		const url = new URL(request.url);
		const route = routes[`${url.origin}${url.pathname}`];
		return route ? route(request) : new Response("no route", { status: 404 });
	}) as typeof fetch;
	return requests;
}

/** Requests whose URL starts with `prefix`. */
export function requestsTo(requests: Request[], prefix: string): Request[] {
	return requests.filter((request) => request.url.startsWith(prefix));
}
