// How a request is watched: what of it may not show in an error, how long it may stay silent, and a refusal the
// provider's own request code answers.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { ProviderStreams, StreamOptions } from "@earendil-works/pi-roam/v1/worker";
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
