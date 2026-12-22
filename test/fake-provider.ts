// A provider on this machine: it records each request and answers with what the test says.

import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Raw } from "../native/types.ts";

export type Seen = { readonly path: string; readonly headers: IncomingHttpHeaders; readonly body: Raw };
export type Answer = (seen: Seen, response: ServerResponse) => void;

export type FakeProvider = {
	readonly url: string;
	readonly seen: Seen[];
	answer: Answer;
	close(): Promise<void>;
};

/** The ports from 1024 on that the Fetch standard blocks. */
const BAD_PORTS = new Set([
	1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export async function fakeProvider(answer: Answer): Promise<FakeProvider> {
	const seen: Seen[] = [];
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const text = Buffer.concat(chunks).toString("utf8");
		const one = {
			path: request.url ?? "",
			headers: request.headers,
			body: text === "" ? undefined : JSON.parse(text),
		};
		seen.push(one);
		fake.answer(one, response);
	});
	// The system may give a port `fetch` refuses to ask ("bad port"): Windows counts up from 1024.
	do {
		if (server.listening) await new Promise((resolve) => server.close(resolve));
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	} while (BAD_PORTS.has((server.address() as AddressInfo).port));
	const fake: FakeProvider = {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		seen,
		answer,
		close: () =>
			new Promise((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
	return fake;
}

/** Answers with `events` as a stream, each named by its `type` as Anthropic and OpenAI name theirs. */
export function stream(response: ServerResponse, events: readonly Raw[]): void {
	response.writeHead(200, { "content-type": "text/event-stream" });
	for (const event of events) {
		if (typeof event.type === "string") response.write(`event: ${event.type}\n`);
		response.write(`data: ${JSON.stringify(event)}\n\n`);
	}
	response.end();
}

export function reply(response: ServerResponse, status: number, body: Raw): void {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify(body));
}

export const claude = (stop: string, blocks: readonly Raw[]): Raw[] => [
	{
		type: "message_start",
		message: {
			id: "msg_1",
			type: "message",
			role: "assistant",
			model: "claude",
			content: [],
			usage: { input_tokens: 10, output_tokens: 1 },
		},
	},
	...blocks,
	{ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 20 } },
	{ type: "message_stop" },
];

/** Claude searching, citing one of two results. */
export const claudeSearch = claude("end_turn", [
	{
		type: "content_block_start",
		index: 0,
		content_block: { type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "node lts" } },
	},
	{ type: "content_block_stop", index: 0 },
	{
		type: "content_block_start",
		index: 1,
		content_block: {
			type: "web_search_tool_result",
			tool_use_id: "srv_1",
			content: [
				{
					type: "web_search_result",
					title: "Node releases",
					url: "https://nodejs.org/en/about/releases?utm_source=x",
				},
				{ type: "web_search_result", title: "Other", url: "https://example.com/other" },
			],
		},
	},
	{ type: "content_block_stop", index: 1 },
	{ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Node 26 is LTS." } },
	{
		type: "content_block_delta",
		index: 2,
		delta: {
			type: "citations_delta",
			citation: {
				type: "web_search_result_location",
				cited_text: "Node 26 is LTS.",
				title: "Node releases",
				url: "https://nodejs.org/en/about/releases?utm_source=x",
			},
		},
	},
	{ type: "content_block_stop", index: 2 },
]);

/** Claude calling tool `name`. */
export const claudeCall = (name: string, input: Raw): Raw[] =>
	claude("tool_use", [
		{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name, input: {} } },
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
		},
		{ type: "content_block_stop", index: 0 },
	]);

/** Claude saying `text`. */
export const claudeSays = (text: string): Raw[] =>
	claude("end_turn", [
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
	]);

const gptMessage = {
	type: "message",
	id: "msg_1",
	role: "assistant",
	status: "completed",
	content: [
		{
			type: "output_text",
			text: "Node 26 is LTS.",
			annotations: [
				{
					type: "url_citation",
					start_index: 0,
					end_index: 15,
					title: "Node releases",
					url: "https://nodejs.org/en/about/releases",
				},
			],
		},
	],
};
const gptCall = {
	type: "web_search_call",
	id: "ws_1",
	status: "completed",
	action: { type: "search", query: "node lts", sources: [{ type: "url", url: "https://example.com/other" }] },
};

/** A Responses model searching, citing one address and naming another. */
export const gptSearch: Raw[] = [
	{ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
	{
		type: "response.output_item.added",
		output_index: 0,
		item: { type: "web_search_call", id: "ws_1", status: "in_progress" },
	},
	{ type: "response.web_search_call.searching", output_index: 0, item_id: "ws_1" },
	{ type: "response.output_item.done", output_index: 0, item: gptCall },
	{ type: "response.output_item.added", output_index: 1, item: { ...gptMessage, status: "in_progress", content: [] } },
	{
		type: "response.content_part.added",
		output_index: 1,
		content_index: 0,
		item_id: "msg_1",
		part: { type: "output_text", text: "", annotations: [] },
	},
	{
		type: "response.output_text.delta",
		output_index: 1,
		content_index: 0,
		item_id: "msg_1",
		delta: "Node 26 is LTS.",
	},
	{ type: "response.output_item.done", output_index: 1, item: gptMessage },
	{
		type: "response.completed",
		response: {
			id: "resp_1",
			status: "completed",
			output: [gptCall, gptMessage],
			usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
		},
	},
];

/** Gemini answering from one page found. */
export const geminiSearch: Raw[] = [
	{ candidates: [{ content: { role: "model", parts: [{ text: "Node 26 " }] } }] },
	{
		candidates: [
			{
				content: { role: "model", parts: [{ text: "is LTS." }] },
				finishReason: "STOP",
				groundingMetadata: {
					webSearchQueries: ["node lts"],
					groundingChunks: [{ web: { title: "nodejs.org", uri: "https://nodejs.org/en/about/releases" } }],
					groundingSupports: [{ segment: { endIndex: 15, text: "Node 26 is LTS." }, groundingChunkIndices: [0] }],
				},
			},
		],
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
	},
];

/** Gemini answering from an address it read, and one it could not. */
export const geminiUrls: Raw[] = [
	{
		candidates: [
			{
				content: { role: "model", parts: [{ text: "It lists releases." }] },
				finishReason: "STOP",
				urlContextMetadata: {
					urlMetadata: [
						{ retrievedUrl: "https://nodejs.org/", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" },
						{ retrievedUrl: "https://gone.example/", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_ERROR" },
					],
				},
			},
		],
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
	},
];
