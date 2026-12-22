// The two tools against a provider on this machine, through pi-ai's real request code: what is sent, what comes back,
// a stop, an echoed key, and models without a search.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { type Api, BACKGROUND_CONTEXT, type Model, withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	anthropicMessagesApi,
	createModels,
	createProvider,
	googleGenerativeAIApi,
	mistralConversationsApi,
	openAICompletionsApi,
	openAIResponsesApi,
	type ProviderStreams,
	type StreamOptions,
	type ToolExecutionApi,
	type ToolExecutionResult,
} from "@earendil-works/pi-roam/v1/worker";
import type { Raw } from "../native/types.ts";
import { urlContextTool, webSearchTool } from "../tools.ts";
import {
	claudeSearch,
	type FakeProvider,
	fakeProvider,
	geminiSearch,
	geminiUrls,
	gptSearch,
	reply,
	stream,
} from "./fake-provider.ts";

const KEY = "sk-test-0123456789";
const HEADER = "configured-header-value";

let fake: FakeProvider;
beforeEach(async () => {
	fake = await fakeProvider((_seen, response) => reply(response, 500, { error: "no answer set" }));
});
afterEach(() => fake.close());

type Setup = {
	readonly api: Api;
	readonly path?: string;
	readonly model?: Partial<Model<Api>>;
	readonly provider?: string;
	readonly thinking?: string;
	/** The provider's own request code, over pi-ai's of the model's protocol. */
	readonly code?: (streams: ProviderStreams) => ProviderStreams;
};

/** Runs tool `name` as a conversation on the model `setup` says. */
async function call(
	name: "web_search" | "url_context",
	args: Raw,
	{ api, path = "", model = {}, provider = "n_provider", thinking = "off", code = (streams) => streams }: Setup,
	signal?: AbortSignal,
): Promise<ToolExecutionResult & { text: string; details: Raw }> {
	const models = createModels();
	models.setProvider(
		createProvider({
			id: provider,
			name: "Fake",
			auth: {
				apiKey: {
					name: "key",
					resolve: async () => ({ auth: { apiKey: KEY, headers: { "x-gateway-pass": HEADER } } }),
				},
			},
			api: {
				"anthropic-messages": code(anthropicMessagesApi()),
				"openai-responses": code(openAIResponsesApi()),
				"openai-completions": openAICompletionsApi(),
				"google-generative-ai": code(googleGenerativeAIApi()),
				"mistral-conversations": mistralConversationsApi(),
			},
			models: [
				{
					id: "m1",
					name: "Model",
					api,
					provider,
					baseUrl: `${fake.url}${path}`,
					reasoning: false,
					input: ["text"],
					cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 100_000,
					maxTokens: 9000,
					...model,
				} as Model<Api>,
			],
		}),
	);
	const outputs: string[] = [];
	const stub = {
		conversationId: 1,
		models,
		agent: async () => ({ model: { provider, modelId: model.id ?? "m1" }, thinkingLevel: thinking }),
		output: (text: string) => void outputs.push(text),
	} as unknown as ToolExecutionApi;
	const tool = name === "web_search" ? webSearchTool("s1") : urlContextTool("s1");
	const context = signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
	const result = (await tool.execute(args, stub, context)) as ToolExecutionResult;
	const text = result.output?.map((part) => (part.type === "text" ? part.text : "")).join("") ?? "";
	return { ...result, text, details: result.details };
}

describe("anthropic-messages", () => {
	it("asks for Anthropic's search with the login's key and the configured headers, and cites its sources", async () => {
		fake.answer = (_seen, response) => stream(response, claudeSearch);
		const found = await call(
			"web_search",
			{ query: "node lts?", urls: ["https://a.example/"] },
			{ api: "anthropic-messages", model: { headers: { "x-model": "from-the-model" } } },
		);
		const [seen] = fake.seen;
		assert.equal(seen!.path.split("?")[0], "/v1/messages");
		assert.equal(seen!.headers["x-api-key"], KEY);
		assert.equal(seen!.headers["x-gateway-pass"], HEADER);
		assert.equal(seen!.headers["x-model"], "from-the-model");
		assert.deepEqual(seen!.body, {
			model: "m1",
			max_tokens: 3000,
			messages: [{ role: "user", content: "node lts?\n\nAlso analyze these URLs:\nhttps://a.example/" }],
			tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 10, allowed_callers: ["direct"] }],
			stream: true,
		});
		assert.notEqual(found.isError, true);
		assert.equal(
			found.text,
			"Node 26 is LTS.[1]\n\n## Sources\n1. [Node releases](https://nodejs.org/en/about/releases)\n" +
				"2. [Other](https://example.com/other)",
		);
		assert.equal(found.details.providerKind, "anthropic");
		assert.deepEqual(found.details.searchQueries, ["node lts"]);
		assert.equal(found.details.grounded, true);
		assert.equal(found.usage?.output, 20);
	});
});

describe("openai-responses", () => {
	const at = { api: "openai-responses", path: "/v1" } as const;

	it("asks for the Responses search and cites its sources", async () => {
		fake.answer = (_seen, response) => stream(response, gptSearch);
		const found = await call("web_search", { query: "node lts?" }, at);
		const [seen] = fake.seen;
		assert.equal(seen!.path, "/v1/responses");
		assert.equal(seen!.headers.authorization, `Bearer ${KEY}`);
		assert.deepEqual(seen!.body, {
			model: "m1",
			input: [{ role: "user", content: [{ type: "input_text", text: "node lts?" }] }],
			tools: [{ type: "web_search" }],
			include: ["web_search_call.action.sources", "web_search_call.results"],
			stream: true,
			store: false,
		});
		assert.equal(
			found.text,
			"Node 26 is LTS.[1]\n\n## Sources\n1. [Node releases](https://nodejs.org/en/about/releases)\n\n" +
				"## Additional Search Results\n1. other - https://example.com/other",
		);
		assert.deepEqual(found.details.searchQueries, ["node lts"]);
	});

	it("puts a citation's mark in its own message when the model spoke before it searched", async () => {
		const before = { type: "message", id: "msg_0", role: "assistant", status: "completed" };
		const text = { type: "output_text", text: "I will look.", annotations: [] };
		const at0 = { output_index: 9, content_index: 0, item_id: "msg_0" };
		fake.answer = (_seen, response) =>
			stream(response, [
				gptSearch[0],
				{ type: "response.output_item.added", output_index: 9, item: { ...before, content: [] } },
				{ type: "response.content_part.added", ...at0, part: { ...text, text: "" } },
				{ type: "response.output_text.delta", ...at0, delta: "I will look." },
				{ type: "response.output_item.done", output_index: 9, item: { ...before, content: [text] } },
				...gptSearch.slice(1),
			]);
		const found = await call("web_search", { query: "q" }, at);
		assert.match(found.text, /^I will look\.\n\nNode 26 is LTS\.\[1\]\n/);
	});

	it("takes the conversation's thinking level, as the model maps it", async () => {
		fake.answer = (_seen, response) => stream(response, gptSearch);
		const model = { reasoning: true, thinkingLevelMap: { high: "very-high" } } as Partial<Model<Api>>;
		await call("web_search", { query: "q" }, { ...at, model, thinking: "high" });
		await call("web_search", { query: "q" }, { ...at, model, thinking: "off" });
		assert.deepEqual(
			fake.seen.map(({ body }) => body.reasoning),
			[{ effort: "very-high" }, undefined],
		);
	});

	it("speaks to Grok behind a gateway in Grok's shape, unless compat says otherwise", async () => {
		fake.answer = (_seen, response) => stream(response, gptSearch);
		const found = await call("web_search", { query: "q" }, { ...at, model: { id: "grok-4.6" } });
		assert.match(found.text, /^Node 26 is LTS\.\n/);
		const compat = { webSearchDialect: "openai" } as Model<Api>["compat"];
		await call("web_search", { query: "q" }, { ...at, model: { id: "grok-4.6", compat } });
		assert.deepEqual(fake.seen[0]!.body.input, [{ role: "user", content: "q" }]);
		assert.deepEqual(fake.seen[0]!.body.include, ["web_search_call.action.sources"]);
		assert.equal(fake.seen[1]!.body.include.length, 2);
	});

	it("shows an error the stream reports", async () => {
		fake.answer = (_seen, response) =>
			stream(response, [
				{ type: "response.failed", response: { status: "failed", error: { code: "x", message: "search is off" } } },
			]);
		const found = await call("web_search", { query: "q" }, at);
		assert.equal(found.isError, true);
		assert.match(found.text, /^Error: .*search is off/);
	});
});

describe("google-generative-ai", () => {
	const at = { api: "google-generative-ai", path: "/v1beta" } as const;

	it("asks with Google Search and cites the pages found", async () => {
		fake.answer = (_seen, response) => stream(response, geminiSearch);
		const found = await call("web_search", { query: "node lts?" }, at);
		const [seen] = fake.seen;
		assert.equal(seen!.path, "/v1beta/models/m1:streamGenerateContent?alt=sse");
		assert.equal(seen!.headers["x-goog-api-key"], KEY);
		assert.deepEqual(seen!.body.contents, [{ role: "user", parts: [{ text: "node lts?" }] }]);
		assert.deepEqual(seen!.body.tools, [{ googleSearch: {} }]);
		assert.equal(
			found.text,
			"Node 26 is LTS.[1]\n\n## Sources\n1. [nodejs.org](https://nodejs.org/en/about/releases)",
		);
	});

	it("reads addresses with URL Context, a YouTube video as a file, and says which failed", async () => {
		fake.answer = (_seen, response) => stream(response, geminiUrls);
		const video = "https://www.youtube.com/watch?v=abcdefghijk";
		const found = await call(
			"url_context",
			{ query: "what is it?", urls: ["https://nodejs.org/", video, "https://gone.example/"] },
			at,
		);
		const [seen] = fake.seen;
		assert.deepEqual(seen!.body.tools, [{ urlContext: {} }]);
		assert.deepEqual(seen!.body.contents[0].parts, [
			{ fileData: { fileUri: video, mimeType: "video/mp4" } },
			{ text: "what is it?\n\nURLs:\nhttps://nodejs.org/\nhttps://gone.example/" },
		]);
		assert.match(
			found.text,
			/^It lists releases\.\n\n## URL Status\n✅ Retrieved: 1\n❌ Failed: 1\n- https:\/\/gone/,
		);
		assert.deepEqual(found.details.retrieved, ["https://nodejs.org/"]);
	});
});

describe("a provider whose request code builds the address itself", () => {
	const PATHS = { "openai-responses": "/v1", "google-generative-ai": "/v1beta", "anthropic-messages": "" } as const;
	/** Models are defined at the service's root; the code adds the protocol's path and a beta, and keeps to the root. */
	const service = (streams: ProviderStreams): ProviderStreams => {
		const sent = (model: Model<Api>) => ({
			...model,
			baseUrl: model.baseUrl + PATHS[model.api as keyof typeof PATHS],
		});
		const guarded = (options: StreamOptions = {}): StreamOptions => ({
			...options,
			onPayload: async (built, model) => {
				const next = { ...(built as object), betas: ["service-beta"] };
				return (await options.onPayload?.(next, model)) ?? next;
			},
			fetch: async (input, init) => {
				const response = await options.fetch!(input, { ...init, redirect: "manual" });
				if (response.status >= 300 && response.status < 400) throw new Error("refused to leave the service");
				return response;
			},
		});
		return {
			stream: (model, context, options) => streams.stream(sent(model), context, guarded(options)),
			streamSimple: (model, context, options) => streams.streamSimple(sent(model), context, guarded(options)),
		};
	};
	for (const [api, path, events] of [
		["anthropic-messages", "/v1/messages", claudeSearch],
		["openai-responses", "/v1/responses", gptSearch],
		["google-generative-ai", "/v1beta/models/m1:streamGenerateContent", geminiSearch],
	] as const)
		it(`is asked at its own address on ${api}`, async () => {
			fake.answer = (_seen, response) => stream(response, events);
			const found = await call("web_search", { query: "q" }, { api, code: service });
			assert.equal(fake.seen[0]!.path.split("?")[0], path);
			assert.match(found.text, /## Sources/);
			if (api === "anthropic-messages") assert.equal(fake.seen[0]!.headers["anthropic-beta"], "service-beta");
		});

	it("refuses a redirect in its own words", async () => {
		fake.answer = (_seen, response) => response.writeHead(302, { location: "https://elsewhere.example/" }).end();
		const found = await call("web_search", { query: "q" }, { api: "openai-responses", code: service });
		assert.match(found.text, /^Error: .*refused to leave the service/);
		assert.equal(fake.seen.length, 1);
	});
});

describe("a model without a search", () => {
	it("is refused for DeepSeek's chat protocol, whose search is at another route", async () => {
		const found = await call("web_search", { query: "q" }, { api: "openai-completions", provider: "deepseek" });
		assert.match(found.text, /does not support native web search/);
		assert.equal(fake.seen.length, 0);
	});

	for (const api of ["openai-completions", "mistral-conversations"] as const)
		it(`is refused on ${api}, with nothing sent`, async () => {
			const found = await call("web_search", { query: "q" }, { api });
			assert.equal(found.isError, true);
			assert.match(
				found.text,
				new RegExp(`^Failed: The current model m1 \\(Fake/${api}\\) does not support native web`),
			);
			assert.equal(found.details.error, "unsupported_model");
			assert.equal(fake.seen.length, 0);
		});

	it("is refused url_context when it only searches", async () => {
		const found = await call(
			"url_context",
			{ query: "q", urls: ["https://a.example/"] },
			{ api: "anthropic-messages" },
		);
		assert.equal(found.isError, true);
		assert.match(found.text, /^url_context currently requires a Google Gemini-compatible model/);
		assert.equal(fake.seen.length, 0);
	});
});

describe("a failing request", () => {
	for (const [api, path] of [
		["anthropic-messages", ""],
		["openai-responses", "/v1"],
		["google-generative-ai", "/v1beta"],
	] as const) {
		it(`shows ${api}'s error once, without the key and the configured headers`, async () => {
			fake.answer = (_seen, response) => reply(response, 429, { error: { message: `slow down ${KEY} ${HEADER}` } });
			const found = await call("web_search", { query: "q" }, { api, path });
			assert.equal(found.isError, true);
			assert.match(found.text, /API error \(429\): .*slow down \[redacted\] \[redacted\]/);
			assert.equal(fake.seen.length, 1);
		});

		it(`stops ${api}'s request when the call is stopped`, async () => {
			const stop = new AbortController();
			let closed: Promise<void> | undefined;
			fake.answer = (_seen, response) => {
				closed = new Promise((resolve) => response.on("close", resolve));
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write(": waiting\n\n");
				setTimeout(() => stop.abort(new Error("stopped by the test")), 50);
			};
			await assert.rejects(call("web_search", { query: "q" }, { api, path }, stop.signal), /stopped by the test/);
			await closed;
		});
	}
});
