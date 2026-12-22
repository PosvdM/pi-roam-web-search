// How a request is watched: what of it may not show in an error, how long it may stay silent, and a refusal the
// provider's own request code answers.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { lazyStream, type ProviderStreams, type StreamOptions } from "@earendil-works/pi-roam/v1/worker";
import { Secrets } from "../native/secrets.ts";
import type { Raw } from "../native/types.ts";
import { urlContextTool, webSearchTool } from "../tools.ts";
import { callOn, KEY } from "./call.ts";
import {
	claudeSearch,
	type FakeProvider,
	fakeProvider,
	geminiSearch,
	gptSearch,
	reply,
	stream,
} from "./fake-provider.ts";

let fake: FakeProvider;
beforeEach(async () => {
	fake = await fakeProvider((_seen, response) => reply(response, 500, { error: "no answer set" }));
});
afterEach(() => fake.close());
const call = callOn(() => fake);

const PROTOCOLS = [
	{ api: "anthropic-messages", path: "", events: claudeSearch },
	{ api: "openai-responses", path: "/v1", events: gptSearch },
	{ api: "google-generative-ai", path: "/v1beta", events: geminiSearch },
] as const;

describe("an error's text", () => {
	const WITHHELD = /^Error: The provider refused the request\. Its answer isn't shown/;

	for (const { api, path } of PROTOCOLS)
		it(`on ${api} is cut only after the key is out of it`, async () => {
			fake.answer = (_seen, response) =>
				response.writeHead(400, { "content-type": "text/plain" }).end("x".repeat(8001 - KEY.length) + KEY);
			const { text } = await call("web_search", { query: "q" }, { api, path });
			assert.match(text, /API error \(400\): x{100}/);
			assert.doesNotMatch(text, /sk-/);
			assert.ok(text.length <= 8010);
		});

	/** The error shown for a server that echoes `echo`, on a login with `headers`. */
	const shown = async (echo: string, headers: Record<string, string>, path = "/v1") => {
		fake.answer = (_seen, response) => response.writeHead(403).end(`no: ${echo}`);
		return (await call("web_search", { query: "q" }, { api: "openai-responses", path, headers })).text;
	};
	it("is without a short header's value, whatever the header's name", async () => {
		assert.match(await shown("p@ss12", { "x-gateway-pass": "p@ss12" }), /no: \[redacted\]$/);
	});
	it("is withheld when a header's value is too short to cut out", async () => {
		assert.match(await shown("abc", { "x-proxy-pass": "abc" }), WITHHELD);
	});
	it("is without each cookie's value, and isn't withheld for a cookie that is a setting", async () => {
		const text = await shown("session abcdef-123 a=1", { cookie: "session=abcdef-123; a=1" });
		assert.match(text, /no: session \[redacted\] a=1$/);
	});
	it("isn't withheld for the names pi gives itself", async () => {
		assert.match(await shown("why", { "x-opencode-client": "pi", "x-openrouter-title": "pi" }), /no: why$/);
	});
	it("is without a key a person put into a header that names the client", async () => {
		assert.match(await shown("my-title-key", { "x-title": "my-title-key" }), /no: \[redacted\]$/);
	});
	it("is without a key however it is escaped", async () => {
		const key = 'a/b+c&d "e"';
		for (const echo of [key, 'a\\/b+c&d \\"e\\"', encodeURIComponent(key), "a/b+c\\u0026d \\u0022e\\u0022"])
			assert.match(await shown(echo, { "x-secret": key }), /no: \[redacted\]$/);
	});
	it("is without the login in an address's parameters", async () => {
		assert.match(
			await shown("/v1?token=url-token-1", {}, "/v1?token=url-token-1&alt=x"),
			/no: \/v1\?token=\[redacted\]$/,
		);
	});
	it("is without the name and password in an address", () => {
		const secrets = new Secrets();
		secrets.learn("https://some%40user:p%2Fword@host.example/", new Headers());
		assert.equal(
			secrets.redact("https://some%40user:p%2Fword@host.example/ some@user p/word"),
			"https://[redacted]:[redacted]@host.example/ [redacted] [redacted]",
		);
	});
	it("is withheld when a header is too long to look for", async () => {
		const session = "session-0123456789abcdef";
		const cookie = `state=${encodeURIComponent(JSON.stringify({ session, more: '{":,"}'.repeat(3000) }))}`;
		const text = await shown(`${session} ${cookie}`, { cookie });
		assert.match(text, WITHHELD);
		assert.ok(!text.includes("0123456789abcdef") && text.length < 200);
	});
	it("is without a value with backslashes, and soon there in a text full of them", () => {
		const secrets = new Secrets();
		const value = String.raw`ab\\\\\\\\/c\d`;
		secrets.learn("https://host.example/", new Headers({ "x-secret": value }));
		const once = JSON.stringify(value).slice(1, -1);
		for (const echo of [value, once, once.replace("/", "\\/"), JSON.stringify(once), encodeURIComponent(value)])
			assert.match(secrets.redact(`no ${echo} there`), /^no "?\[redacted\]"? there$/, echo);
		const started = performance.now();
		secrets.redact(`ab${"\\".repeat(20_000)} ${"\\/".repeat(20_000)}`);
		assert.ok(performance.now() - started < 1000);
	});
	it("shortened by pi-ai is without the start of a key at its end", () => {
		const secrets = new Secrets();
		secrets.learn("https://host.example/", new Headers({ authorization: `Bearer ${KEY}` }));
		assert.equal(
			secrets.redact(`no ${KEY.slice(0, 9)}... [truncated 20 chars]`),
			"no [redacted]... [truncated 20 chars]",
		);
	});
});

describe("a refusal", () => {
	/** Request code that signs in again on a 401, once. */
	const signingIn = (streams: ProviderStreams): ProviderStreams => {
		const code = (options: StreamOptions = {}): StreamOptions => ({
			...options,
			fetch: async (input, init) => {
				const first = await options.fetch!(input, init);
				return first.status === 401 ? options.fetch!(input, init) : first;
			},
		});
		return {
			stream: (model, context, options) => streams.stream(model, context, code(options)),
			streamSimple: (model, context, options) => streams.streamSimple(model, context, code(options)),
		};
	};
	for (const { api, path, events } of PROTOCOLS) {
		it(`on ${api} is the request code's to answer`, async () => {
			fake.answer = (_seen, response) =>
				fake.seen.length === 1 ? reply(response, 401, { error: "expired" }) : stream(response, events);
			const found = await call("web_search", { query: "q" }, { api, path, code: signingIn });
			assert.notEqual(found.isError, true);
			assert.equal(fake.seen.length, 2);
		});
		it(`on ${api} is told as the last one was`, async () => {
			fake.answer = (_seen, response) =>
				reply(response, fake.seen.length === 1 ? 401 : 403, { error: `refusal ${fake.seen.length}` });
			const { text } = await call("web_search", { query: "q" }, { api, path, code: signingIn });
			assert.match(text, /API error \(403\): .*refusal 2/);
		});
	}
	/** Request code whose `fetch` is `make` of the plugin's. */
	const fetching =
		(make: (fetch: NonNullable<StreamOptions["fetch"]>) => NonNullable<StreamOptions["fetch"]>) =>
		(streams: ProviderStreams): ProviderStreams => ({
			...streams,
			stream: (model, context, options) =>
				streams.stream(model, context, { ...options, fetch: make(options!.fetch!) }),
		});
	for (const { api, path } of PROTOCOLS) {
		it(`on ${api} doesn't hide why signing in again failed`, async () => {
			fake.answer = (_seen, response) => reply(response, 401, { error: { message: "the token expired" } });
			const code = fetching((fetch) => async (input, init) => {
				await fetch(input, init);
				throw new Error("the refresh token was revoked");
			});
			const { text } = await call("web_search", { query: "q" }, { api, path, code });
			assert.match(text, /the refresh token was revoked\n\w+ API error \(401\): .*the token expired/);
		});
		for (const [kind, body] of [
			["JSON", '{\n  "error": {"message": "no \\"q\\"\\nhere", "code": 7}\n}'],
			["text", "no\nhere"],
			["nothing", ""],
			["a long text", `no ${"x".repeat(5000)}`],
		] as const)
			it(`on ${api} is told once: ${kind}`, async () => {
				for (const type of kind === "JSON" ? ["application/json", "text/plain"] : ["text/plain"]) {
					fake.answer = (_seen, response) => response.writeHead(403, { "content-type": type }).end(body);
					const { text } = await call("web_search", { query: "q" }, { api, path });
					assert.match(text, /^Error: \w+ API error \(403\): /);
					assert.ok(text.endsWith(body === "" ? "Forbidden" : body), text.slice(0, 300));
				}
			});
		it(`on ${api} is told once where the provider took the key out of it already`, async () => {
			fake.answer = (_seen, response) => reply(response, 401, { error: { message: `bad key ${KEY}` } });
			const code = (streams: ProviderStreams): ProviderStreams => ({
				...streams,
				stream: (model, context, options) =>
					lazyStream(model, async () => {
						const events = streams.stream(model, context, options);
						return (async function* () {
							for await (const event of events) {
								if (event.type === "error")
									event.error.errorMessage = event.error.errorMessage?.replaceAll(KEY, "[redacted]");
								yield event;
							}
						})();
					}),
			});
			const { text } = await call("web_search", { query: "q" }, { api, path, code });
			assert.match(text, /^Error: \w+ API error \(401\): .*bad key \[redacted\]/);
			assert.equal(text.split("bad key").length, 2);
		});
		it(`on ${api} is a failed connection's reason where there was no answer`, async () => {
			const code = fetching((fetch) => (_input, init) => fetch("http://127.0.0.1:9/", init));
			const { text } = await call("web_search", { query: "q" }, { api, path, code });
			assert.match(text, /^Error: .*(ECONNREFUSED|bad port)/);
		});
	}
	it("stops with the call though the request code has a signal of its own", async () => {
		const stop = new AbortController();
		let closed: Promise<void> | undefined;
		fake.answer = (_seen, response) => {
			closed = new Promise((resolve) => response.on("close", resolve));
			setTimeout(() => stop.abort(new Error("stopped by the test")), 50);
		};
		const code = fetching(
			(fetch) => (input, init) => fetch(input, { ...init, signal: new AbortController().signal }),
		);
		const setup = { api: "openai-responses", path: "/v1", code } as const;
		await assert.rejects(call("web_search", { query: "q" }, setup, stop.signal), /stopped by the test/);
		await closed;
	});
	it("whose text never ends stops with the call", async () => {
		const stop = new AbortController();
		fake.answer = (_seen, response) => {
			response.writeHead(500);
			response.write("so far");
			setTimeout(() => stop.abort(new Error("stopped by the test")), 50);
		};
		const asked = call("web_search", { query: "q" }, { api: "openai-responses", path: "/v1" }, stop.signal);
		await assert.rejects(asked, /stopped by the test/);
	});
});

describe("a silent provider", () => {
	afterEach(() => mock.restoreAll());
	for (const { api, path, events } of PROTOCOLS)
		it(`on ${api} is waited for 15 minutes, before its headers and between two parts`, async () => {
			fake.answer = (_seen, response) => stream(response, events);
			const dispatcher = (globalThis as Raw)[Symbol.for("undici.globalDispatcher.2")];
			const dispatch = mock.method(dispatcher, "dispatch");
			await call("web_search", { query: "q" }, { api, path });
			const [options] = dispatch.mock.calls[0]!.arguments as Raw[];
			assert.equal(dispatch.mock.callCount(), 1);
			assert.deepEqual([options.headersTimeout, options.bodyTimeout], [900_000, 900_000]);
		});
});

it("is not sent again by a restart: neither tool is safe to replay", () => {
	for (const tool of [webSearchTool("s"), urlContextTool("s")]) assert.equal(tool.replay, undefined);
});
