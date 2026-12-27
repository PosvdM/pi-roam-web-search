// What the tools make of an answer: the text and its parts, the numbers in it and the sources they name, and answers
// that are missing, refused or cut short.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Raw } from "../native/types.ts";
import { callOn } from "./call.ts";
import { claude, claudeSearch, type FakeProvider, fakeProvider, reply, stream } from "./fake-provider.ts";

let fake: FakeProvider;
beforeEach(async () => {
	fake = await fakeProvider((_seen, response) => reply(response, 500, { error: "no answer set" }));
});
afterEach(() => fake.close());
const call = callOn(() => fake);
const answer = (events: readonly Raw[]) => {
	fake.answer = (_seen, response) => stream(response, events);
};

const CLAUDE = { api: "anthropic-messages" } as const;
const GPT = { api: "openai-responses", path: "/v1" } as const;
const GEMINI = { api: "google-generative-ai", path: "/v1beta" } as const;

/** The lines of the answer's list of sources. */
const sourcesIn = (text: string): string[] => {
	const [, list] = text.split("## Sources\n");
	assert.ok(list, `no sources in ${text}`);
	return list.split("\n\n")[0]!.split("\n");
};

const cite = (url: string, end: number, title?: string): Raw => ({
	type: "url_citation",
	start_index: 0,
	end_index: end,
	url,
	...(title === undefined ? {} : { title }),
});
const said = (id: string, text: string, annotations: Raw[] = []): Raw => ({
	type: "message",
	id,
	role: "assistant",
	status: "completed",
	content: [{ type: "output_text", text, annotations }],
});
const usage = { input_tokens: 10, output_tokens: 20, total_tokens: 30 };
const done = (output: Raw[], rest: Raw = { status: "completed" }): Raw => ({
	type: rest.status === "incomplete" ? "response.incomplete" : "response.completed",
	response: { id: "resp_1", output, usage, ...rest },
});
/** A Responses stream saying `message` in `pieces`, each event with the id `idOf` gives. */
const saying = (message: Raw, pieces: string[], idOf = (_at: number) => message.id, place = 0): Raw[] => [
	{
		type: "response.output_item.added",
		output_index: place,
		item: { ...message, id: idOf(0), status: "in_progress", content: [] },
	},
	...pieces.map((delta, at) => ({
		type: "response.output_text.delta",
		output_index: place,
		content_index: 0,
		item_id: idOf(at + 1),
		delta,
	})),
];

/** A Gemini answer: one candidate per chunk. */
const gemini = (...candidates: Raw[]): Raw[] =>
	candidates.map((candidate, at) => ({
		candidates: [candidate],
		...(at === candidates.length - 1
			? { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 } }
			: {}),
	}));
const parts = (text: string) => ({ content: { role: "model", parts: [{ text }] } });
const web = (title: string, uri: string) => ({ web: { title, uri } });
const support = (endIndex: number, ...groundingChunkIndices: number[]) => ({
	segment: { endIndex },
	groundingChunkIndices,
});

describe("the parts of an OpenAI answer", () => {
	it("are one part when each event has another item id, as from GitHub Copilot", async () => {
		const message = said("final", "Node 26 is LTS.", [cite("https://nodejs.org/", 15, "Node")]);
		answer([...saying(message, ["Node", " 26", " is", " LTS", "."], (at) => `id_${at}`), done([message])]);
		const { text } = await call("web_search", { query: "q" }, GPT);
		assert.equal(text, "Node 26 is LTS.[1]\n\n## Sources\n1. [Node](https://nodejs.org/)");
	});

	it("keep their citations when the final output counts its items otherwise", async () => {
		const first = said("m0", "I will look.");
		const second = said("m1", "Node 26 is LTS.", [cite("https://nodejs.org/", 15, "Node")]);
		answer([
			...saying(first, ["I will look."], () => "m0", 0),
			...saying(second, ["Node 26 is LTS."], () => "m1", 3),
			done([first, second]),
		]);
		const { text } = await call("web_search", { query: "q" }, GPT);
		assert.match(text, /^I will look\.\n\nNode 26 is LTS\.\[1\]\n/);
	});
});

describe("a number in the text", () => {
	it("names Gemini's page, cited in another order than found", async () => {
		answer(
			gemini({
				...parts("Node 26 is LTS."),
				finishReason: "STOP",
				groundingMetadata: {
					groundingChunks: [web("A", "https://a.example/"), web("B", "https://b.example/")],
					groundingSupports: [support(8, 1), support(15, 0)],
				},
			}),
		);
		const { text } = await call("web_search", { query: "q" }, GEMINI);
		assert.match(text, /^Node 26 \[1\]is LTS\.\[2\]\n/);
		assert.deepEqual(sourcesIn(text), ["1. [B](https://b.example/)", "2. [A](https://a.example/)"]);
	});

	it("is left out for a Gemini page that isn't listed, and counts characters, not bytes", async () => {
		answer(
			gemini({
				...parts("版本 26 😀 是 LTS。"),
				finishReason: "STOP",
				groundingMetadata: {
					groundingChunks: [
						web("Data", "https://a.example/data.csv"),
						web("B", "https://b.example/?utm_source=x"),
						web("B again", "https://b.example/#part"),
					],
					groundingSupports: [support(6, 0), support(14, 1, 2)],
				},
			}),
		);
		const { text } = await call("web_search", { query: "q" }, GEMINI);
		assert.match(text, /^版本 26 😀\[1\] 是 LTS。\n/);
		assert.deepEqual(sourcesIn(text), ["1. [B](https://b.example/)"]);
	});

	it("skips OpenAI's citation of an address that isn't listed", async () => {
		const message = said("m", "Data. Docs.", [
			cite("https://a.example/data.csv", 5, "Data"),
			cite("https://b.example/docs", 11, "Docs"),
		]);
		answer([...saying(message, ["Data. Docs."]), done([message])]);
		const { text } = await call("web_search", { query: "q" }, GPT);
		assert.match(text, /^Data\. Docs\.\[1\]\n/);
		assert.deepEqual(sourcesIn(text), ["1. [Docs](https://b.example/docs)"]);
	});

	it("is one for an address cited first without its title and then with it", async () => {
		const message = said("m", "Docs.", [cite("https://b.example/docs", 5, "The docs")]);
		answer([
			...saying(message, ["Docs."]),
			{
				type: "response.output_text.annotation.added",
				output_index: 0,
				content_index: 0,
				item_id: "m",
				annotation: cite("https://b.example/docs", 5),
			},
			done([message]),
		]);
		const { text } = await call("web_search", { query: "q" }, GPT);
		assert.equal(text, "Docs.[1]\n\n## Sources\n1. [The docs](https://b.example/docs)");
	});

	it("becomes the list's where Grok wrote it into the text", async () => {
		const words = "One.[[4]](https://b.example/x_(y)) Two.[[2]](https://a.example/)";
		const message = said("m", words, [cite("https://a.example/", 60, "2"), cite("https://b.example/x_(y)", 30, "4")]);
		answer([...saying(message, [words]), done([message])]);
		const { text } = await call("web_search", { query: "q" }, { ...GPT, model: { id: "grok-4.6" } });
		assert.match(text, /^One\.\[\[2\]\]\(https:\/\/b\.example\/x_\(y\)\) Two\.\[\[1\]\]\(https:\/\/a\.example\/\)\n/);
		assert.deepEqual(sourcesIn(text), ["1. [a.example](https://a.example/)", "2. [x_(y)](https://b.example/x_(y))"]);
	});

	it("skips Claude's citation of an address that isn't listed", async () => {
		const result = (url: string, title: string) => ({ type: "web_search_result", url, title });
		const citation = (cited_text: string, url: string) => ({
			type: "content_block_delta",
			index: 1,
			delta: { type: "citations_delta", citation: { type: "web_search_result_location", cited_text, url } },
		});
		answer(
			claude("end_turn", [
				{
					type: "content_block_start",
					index: 0,
					content_block: {
						type: "web_search_tool_result",
						tool_use_id: "srv_1",
						content: [result("https://a.example/data.csv", "Data"), result("https://b.example/docs", "Docs")],
					},
				},
				{ type: "content_block_stop", index: 0 },
				{ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Data here. Docs here." } },
				citation("Data here.", "https://a.example/data.csv"),
				citation("Docs here.", "https://b.example/docs"),
				{ type: "content_block_stop", index: 1 },
			]),
		);
		const { text } = await call("web_search", { query: "q" }, CLAUDE);
		assert.equal(text, "Data here. Docs here.[1]\n\n## Sources\n1. [Docs](https://b.example/docs)");
	});
});

describe("Gemini's metadata", () => {
	const grounding = {
		webSearchQueries: ["node lts"],
		groundingChunks: [web("Node", "https://nodejs.org/")],
		groundingSupports: [support(15, 0)],
	};
	it("outlasts an empty one after it", async () => {
		answer(
			gemini(
				{ ...parts("Node 26 is LTS."), groundingMetadata: grounding },
				{ ...parts(""), finishReason: "STOP", groundingMetadata: {} },
			),
		);
		const { text, details } = await call("web_search", { query: "q" }, GEMINI);
		assert.equal(text, "Node 26 is LTS.[1]\n\n## Sources\n1. [Node](https://nodejs.org/)");
		assert.deepEqual(details.searchQueries, ["node lts"]);
	});

	it("is put together from its pieces, each support with the pages of its own list", async () => {
		answer(
			gemini(
				{ ...parts("Node 26 is LTS."), groundingMetadata: grounding },
				{
					...parts(" Bun is new."),
					finishReason: "STOP",
					groundingMetadata: {
						groundingChunks: [web("Bun", "https://bun.sh/")],
						groundingSupports: [support(27, 0)],
					},
				},
			),
		);
		const { text } = await call("web_search", { query: "q" }, GEMINI);
		assert.match(text, /^Node 26 is LTS\.\[1\] Bun is new\.\[2\]\n/);
		assert.deepEqual(sourcesIn(text), ["1. [Node](https://nodejs.org/)", "2. [Bun](https://bun.sh/)"]);
	});

	for (const [written, metadata, entry] of [
		[
			"camel case",
			"urlContextMetadata",
			{
				urlMetadata: [{ retrievedUrl: "https://a.example/", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" }],
			},
		],
		[
			"snake case",
			"url_context_metadata",
			{
				url_metadata: [
					{ retrieved_url: "https://a.example/", url_retrieval_status: "URL_RETRIEVAL_STATUS_SUCCESS" },
				],
			},
		],
	] as const)
		it(`on addresses, in ${written}, outlasts an empty one after it`, async () => {
			answer(gemini({ ...parts("A page."), [metadata]: entry }, { finishReason: "STOP", [metadata]: {} }));
			const { text, details } = await call("url_context", { query: "q", urls: ["https://a.example/"] }, GEMINI);
			assert.equal(text, "A page.");
			assert.deepEqual(details.retrieved, ["https://a.example/"]);
		});
});

describe("Google's redirects", () => {
	afterEach(() => mock.restoreAll());
	it("are all followed, and two to one page are one source", async () => {
		const redirect = (at: number) => `https://vertexaisearch.cloud.google.com/grounding-api-redirect/${at}`;
		answer(
			gemini({
				...parts("Answer."),
				finishReason: "STOP",
				groundingMetadata: {
					groundingChunks: Array.from({ length: 30 }, (_, at) => web(`Page ${at}`, redirect(at))),
					groundingSupports: [support(7, 29)],
				},
			}),
		);
		const real = globalThis.fetch;
		mock.method(globalThis, "fetch", async (input: Raw, init: Raw) => {
			const at = /grounding-api-redirect\/(\d+)$/.exec(String(input))?.[1];
			if (at === undefined) return real(input, init);
			// The last page is the first one again.
			return new Response(null, { status: 302, headers: { location: `https://a.example/${Number(at) % 29}` } });
		});
		const { text } = await call("web_search", { query: "q" }, GEMINI);
		assert.match(text, /^Answer\.\[1\]\n/);
		assert.equal(sourcesIn(text)[0], "1. [Page 29](https://a.example/0)");
		assert.equal(sourcesIn(text).length, 29);
	});

	it("stop with the call", async () => {
		answer(
			gemini({
				...parts("Answer."),
				finishReason: "STOP",
				groundingMetadata: {
					groundingChunks: [web("A", "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc")],
				},
			}),
		);
		const stop = new AbortController();
		const real = globalThis.fetch;
		mock.method(globalThis, "fetch", (input: Raw, init: Raw) => {
			if (!String(input).startsWith("https://vertexaisearch")) return real(input, init);
			setTimeout(() => stop.abort(new Error("stopped by the test")), 20);
			return new Promise((_resolve, reject) => {
				init.signal.addEventListener("abort", () => reject(init.signal.reason));
			});
		});
		await assert.rejects(call("web_search", { query: "q" }, GEMINI, stop.signal), /stopped by the test/);
	});
});

describe("an answer without streamed text", () => {
	it("is read from OpenAI's finished message, with its citation in place", async () => {
		const message = said("m", "Node 26 is LTS.", [cite("https://nodejs.org/", 15, "Node")]);
		answer([
			...saying(message, []),
			{ type: "response.output_item.done", output_index: 0, item: message },
			done([message]),
		]);
		const { text } = await call("web_search", { query: "q" }, GPT);
		assert.equal(text, "Node 26 is LTS.[1]\n\n## Sources\n1. [Node](https://nodejs.org/)");
	});

	it("shows a refusal", async () => {
		const message = { ...said("m", ""), content: [{ type: "refusal", refusal: "I can't help with that." }] };
		answer([
			...saying(message, []),
			{
				type: "response.refusal.delta",
				output_index: 0,
				content_index: 0,
				item_id: "m",
				delta: "I can't help with that.",
			},
			{ type: "response.output_item.done", output_index: 0, item: message },
			done([message]),
		]);
		assert.equal((await call("web_search", { query: "q" }, GPT)).text, "I can't help with that.");
	});

	it("is read from pi-ai's message when the provider's request code hands over no events", async () => {
		answer(claudeSearch);
		const { text, isError } = await call(
			"web_search",
			{ query: "q" },
			{
				...CLAUDE,
				code: (streams) => ({
					...streams,
					stream: (model, context, options) =>
						streams.stream(model, context, { ...options, onProviderStreamEvent: undefined }),
				}),
			},
		);
		assert.notEqual(isError, true);
		assert.equal(text, "Node 26 is LTS.");
	});

	for (const [setup, events] of [
		[CLAUDE, claude("end_turn", [])],
		[GPT, [done([])]],
		[GEMINI, gemini({ ...parts(""), finishReason: "STOP" })],
	] as const)
		it(`is an error on ${setup.api}, its cost kept`, async () => {
			answer(events);
			const found = await call("web_search", { query: "q" }, setup);
			assert.equal(found.isError, true);
			assert.equal(found.text, "Error: The provider ended the search without an answer.");
			assert.equal(found.usage?.output, 20);
		});
});

describe("citations of no text", () => {
	const cited = [cite("https://a.example/", 1, "A")];
	const grounding = {
		groundingChunks: [web("A", "https://a.example/")],
		groundingSupports: [support(1, 0)],
	};
	const thought = { content: { role: "model", parts: [{ text: "Hm.", thought: true }] } };
	const result = {
		type: "content_block_delta",
		index: 0,
		delta: {
			type: "citations_delta",
			citation: { type: "web_search_result_location", cited_text: "A", url: "https://a.example/" },
		},
	};
	for (const [name, setup, events] of [
		["Gemini's", GEMINI, gemini({ ...thought, finishReason: "MAX_TOKENS", groundingMetadata: grounding })],
		[
			"Claude's",
			CLAUDE,
			claude("max_tokens", [
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				result,
				{ type: "content_block_stop", index: 0 },
			]),
		],
		...(["m1", "grok-4.6"] as const).map(
			(id) =>
				[
					`${id === "m1" ? "OpenAI" : "Grok"}'s`,
					{ ...GPT, model: { id } },
					[
						...saying(said("m", " ", cited), [" "]),
						done([said("m", " ", cited)], {
							status: "incomplete",
							incomplete_details: { reason: "max_output_tokens" },
						}),
					],
				] as const,
		),
	] as const)
		it(`are no answer: ${name}`, async () => {
			answer(events);
			const found = await call("web_search", { query: "q" }, setup);
			assert.equal(found.isError, true);
			assert.equal(found.text, "Error: The search reached the model's output limit before it gave any answer.");
		});
});

describe("an answer cut short", () => {
	const block = [
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Node 26" } },
		{ type: "content_block_stop", index: 0 },
	];
	const message = said("m", "Node 26");
	for (const [name, setup, events, why] of [
		["Claude's limit", CLAUDE, claude("max_tokens", block), "it was cut off at the model's output limit"],
		["Claude's pause", CLAUDE, claude("pause_turn", block), "the provider paused the turn before it was finished"],
		[
			"OpenAI's limit",
			GPT,
			[
				...saying(message, ["Node 26"]),
				done([message], { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }),
			],
			"it was cut off at the model's output limit",
		],
		[
			"Gemini's limit",
			GEMINI,
			gemini({ ...parts("Node 26"), finishReason: "MAX_TOKENS" }),
			"it was cut off at the model's output limit",
		],
	] as const)
		it(`says so: ${name}`, async () => {
			answer(events);
			const found = await call("web_search", { query: "q" }, setup);
			assert.notEqual(found.isError, true, found.text);
			assert.equal(found.text, `Node 26\n\n⚠️ This answer is incomplete: ${why}.`);
		});
});

it("tells Claude's search query, which comes in pieces after an empty input", async () => {
	const piece = (partial_json: string) => ({
		type: "content_block_delta",
		index: 0,
		delta: { type: "input_json_delta", partial_json },
	});
	answer(
		claude("end_turn", [
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "server_tool_use", id: "srv_1", name: "web_search", input: {} },
			},
			piece('{"que'),
			piece('ry": "node lts"}'),
			{ type: "content_block_stop", index: 0 },
			...claudeSearch.slice(3, -2),
		]),
	);
	const { details } = await call("web_search", { query: "q" }, CLAUDE);
	assert.deepEqual(details.searchQueries, ["node lts"]);
});

describe("resultsOnly", () => {
	const args = { query: "test", resultsOnly: true };
	it("merges provider hits without a generated answer and keeps query parameters", async () => {
		const url = "https://a.example/path?lang=fr";
		const item = {
			type: "web_search_call",
			id: "search",
			status: "completed",
			action: { type: "search", sources: [{ url: `${url}&utm_source=openai#intro`, title: "Page" }] },
			results: [{ url, snippet: "First\nline" }],
		};
		answer([done([item])]);
		const result = await call("web_search", args, GPT);
		assert.equal(result.text, `1. Page — ${url}\n   First line`);
		assert.equal(result.details.resultCount, 1);
		assert.equal(result.usage?.output, 20);
	});
	it("keeps distinct provider pages but does not promote an open_page target into a search hit", async () => {
		const urls = [
			"https://a.example/?lang=fr",
			"https://a.example/?lang=en",
			"https://a.example/#/foo",
			"https://a.example/#/bar",
		];
		answer([
			done([
				{
					type: "web_search_call",
					id: "search",
					status: "completed",
					action: { type: "search", sources: urls.map((url) => ({ url })) },
				},
				{
					type: "web_search_call",
					id: "open",
					status: "completed",
					action: { type: "open_page", url: "https://other.example/" },
				},
			]),
		]);
		const result = await call("web_search", args, GPT);
		assert.equal(result.text, urls.map((url, i) => `${i + 1}. ${url}`).join("\n"));
	});
	it("uses structured annotations and skips an ungrounded model answer", async () => {
		const url = "https://a.example/";
		answer([done([said("msg", "generated", [cite(url, 9, "Page")])])]);
		assert.equal((await call("web_search", args, GPT)).text, `1. Page — ${url}`);
		answer([done([said("msg", "generated https://invented.example")])]);
		const result = await call("web_search", args, GPT);
		assert.equal(result.isError, true);
		assert.match(result.text, /No structured/);
		assert.doesNotMatch(result.text, /invented/);
	});
	it("does not mistake a Gemini grounding segment for a provider snippet", async () => {
		answer(
			gemini({
				...parts("generated"),
				finishReason: "STOP",
				groundingMetadata: {
					groundingChunks: [web("Page", "https://a.example/")],
					groundingSupports: [{ segment: { text: "generated", endIndex: 9 }, groundingChunkIndices: [0] }],
				},
			}),
		);
		assert.equal((await call("web_search", args, GEMINI)).text, "1. Page — https://a.example/");
	});
});
