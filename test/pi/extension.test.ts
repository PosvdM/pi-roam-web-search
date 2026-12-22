// The extension in a real pi session: the model calls a tool, the search goes to the model's own provider, and the answer
// goes back to the model.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	claudeCall,
	claudeSays,
	claudeSearch,
	type FakeProvider,
	fakeProvider,
	reply,
	type Seen,
	stream,
} from "../fake-provider.ts";
import { KEY, type Name, type PiSession, piSession } from "./session.ts";

let fake: FakeProvider;
let pi: PiSession;
const open = async (first: Name) => {
	pi = await piSession(fake, first);
	return pi;
};
beforeEach(async () => {
	fake = await fakeProvider((_seen, response) => reply(response, 500, { error: "no answer set" }));
});
afterEach(async () => {
	await pi.close();
	await fake.close();
	assert.deepEqual(pi.errors, []);
});

const isSearch = ({ body }: Seen) => body.tools?.[0]?.type === "web_search_20260209";
/** Claude calls `name` with `input`, gets `search` for an answer to its search, and ends its turn. */
const calling = (name: string, input: object, search: FakeProvider["answer"]) => {
	let called = false;
	fake.answer = (seen, response) => {
		if (isSearch(seen)) return search(seen, response);
		stream(response, called ? claudeSays("done") : claudeCall(name, input));
		called = true;
	};
};

describe("web_search", () => {
	it("searches with the current model and gives the model the answer with its sources", async () => {
		await open("claude");
		const updates: string[] = [];
		pi.session.subscribe((event) => {
			if (event.type === "tool_execution_update") updates.push(event.partialResult.content[0].text);
		});
		calling("web_search", { query: "node lts?", urls: ["https://a.example/"] }, (_seen, response) =>
			stream(response, claudeSearch),
		);
		const [found] = await pi.prompt("which node?");
		const [, search, after] = fake.seen;
		assert.equal(search!.headers["x-api-key"], KEY);
		assert.deepEqual(search!.body.messages, [
			{ role: "user", content: "node lts?\n\nAlso analyze these URLs:\nhttps://a.example/" },
		]);
		assert.equal(found!.isError, false);
		assert.equal(
			found!.text,
			"Node 26 is LTS.[1]\n\n## Sources\n1. [Node releases](https://nodejs.org/en/about/releases)\n" +
				"2. [Other](https://example.com/other)",
		);
		assert.equal(found!.details.sources.length, 2);
		assert.equal(found!.usage.output, 20);
		assert.match(JSON.stringify(after!.body.messages), /Node 26 is LTS\.\[1\]/);
		assert.equal(updates[0], "Searching and analyzing 1 URL(s)...\n");
	});

	it("reports a refusal as an error, without the key", async () => {
		await open("claude");
		calling("web_search", { query: "q" }, (_seen, response) =>
			reply(response, 400, { error: { message: `no search for ${KEY}` } }),
		);
		const [found] = await pi.prompt("go");
		assert.equal(found!.isError, true);
		assert.match(found!.text, /^Error: Anthropic API error \(400\): .*no search for/);
		assert.ok(!found!.text.includes(KEY));
	});

	it("bounds a long answer and says so", async () => {
		await open("claude");
		const long = Array.from({ length: 3000 }, (_, line) => `line ${line}`).join("\n");
		calling("web_search", { query: "q" }, (_seen, response) => stream(response, claudeSays(long)));
		const [found] = await pi.prompt("go");
		assert.match(found!.text, /line 1999\n\n\[Cut to the first 2000 of 3000 lines\.\]$/);
	});

	it("stops the search when the turn is stopped", async () => {
		await open("claude");
		let closed: Promise<void> | undefined;
		calling("web_search", { query: "q" }, (_seen, response) => {
			closed = new Promise((resolve) => response.on("close", resolve));
			void pi.session.abort();
		});
		const [found] = await pi.prompt("go");
		assert.equal(found!.isError, true);
		await closed;
	});

	it("names the protocols it works on when the model's isn't one", async () => {
		await open("chat");
		const tool = pi.session.getToolDefinition("web_search");
		const context = pi.session.extensionRunner.createContext();
		const found = await tool!.execute("1", { query: "q" }, undefined, undefined, context as never);
		assert.equal((found as { isError?: boolean }).isError, true);
		assert.match(
			JSON.stringify(found.content),
			/chat \(Fake\/openai-completions\) does not support native web search/,
		);
		assert.equal(fake.seen.length, 0);
	});
});

describe("url_context", () => {
	const offered = () => pi.session.getActiveToolNames().includes("url_context");

	it("is offered on Gemini alone, through a switch and a reload", async () => {
		await open("claude");
		assert.equal(offered(), false);
		await pi.session.setModel(pi.model("gemini"));
		assert.equal(offered(), true);
		await pi.session.setModel(pi.model("gpt"));
		assert.equal(offered(), false);
		await pi.session.reload();
		assert.equal(offered(), false);
		await pi.session.setModel(pi.model("gemini"));
		assert.equal(offered(), true);
		assert.ok(pi.session.getActiveToolNames().includes("web_search"));
	});

	it("stays off once switched off on Gemini", async () => {
		await open("gemini");
		pi.session.setActiveToolsByName(pi.session.getActiveToolNames().filter((name) => name !== "url_context"));
		await pi.session.setModel(pi.model("claude"));
		await pi.session.setModel(pi.model("gemini"));
		assert.equal(offered(), false);
	});
});
