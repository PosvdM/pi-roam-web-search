// The extension in a real pi session: the model calls a tool, the search goes to the model's own provider, and the answer
// goes back to the model.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	claudeCall,
	claudeSays,
	claudeSearch,
	type FakeProvider,
	fakeProvider,
	geminiSearch,
	geminiUrls,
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

/** A theme without colors. */
const plain = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as never;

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

	it("keeps the start of an answer whose first line is over the bound", async () => {
		await open("claude");
		calling("web_search", { query: "q" }, (_seen, response) =>
			stream(response, claudeSays(`${"字".repeat(20_000)}\nrest`)),
		);
		const [found] = await pi.prompt("go");
		assert.match(found!.text, /^字{17066}\n\n\[Cut to the first 50 KB\.\]$/);
	});

	it("shows people no control characters", async () => {
		await open("claude");
		const tool = pi.session.getToolDefinition("web_search")!;
		const text = "a\x1b[2Jb\rc\x07d\ne";
		const shown = tool.renderResult!(
			{ content: [{ type: "text", text }], details: undefined },
			{ expanded: true, isPartial: false },
			plain,
			{ isError: false } as never,
		).render(80);
		assert.deepEqual(
			shown.map((line) => line.trimEnd()),
			["abcd", "e"],
		);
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

	it("reads addresses with Gemini, and says folded how many", async () => {
		await open("gemini");
		fake.answer = (_seen, response) => stream(response, geminiUrls);
		const tool = pi.session.getToolDefinition("url_context")!;
		const context = pi.session.extensionRunner.createContext();
		const urls = ["https://nodejs.org/", "https://gone.example/"];
		const found = await tool.execute("1", { query: "q", urls }, undefined, undefined, context as never);
		assert.deepEqual(fake.seen[0]!.body.tools, [{ urlContext: {} }]);
		assert.match(JSON.stringify(found.content), /It lists releases\..*https:\/\/gone\.example\//);
		const folded = tool.renderResult!(found, { expanded: false, isPartial: false }, plain, {
			isError: false,
		} as never).render(80);
		assert.equal(folded.join("").trimEnd(), "1 of 2 URLs read");
	});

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

	const switchOff = () =>
		pi.session.setActiveToolsByName(pi.session.getActiveToolNames().filter((name) => name !== "url_context"));
	/** Closes the session and opens it again from what it kept. */
	const reopen = async (on?: Name) => {
		const kept = pi.session.sessionManager;
		await pi.close();
		pi = await piSession(fake, on, kept);
	};
	const says = (seen: Seen, response: Parameters<FakeProvider["answer"]>[1]) =>
		stream(response, /generateContent/i.test(seen.path) ? geminiSearch : claudeSays("ok"));

	it("stays off once switched off on Gemini, also in the session opened again", async () => {
		fake.answer = says;
		await open("gemini");
		await pi.prompt("one");
		switchOff();
		await pi.session.setModel(pi.model("claude"));
		await pi.prompt("two");
		await pi.session.setModel(pi.model("gemini"));
		assert.equal(offered(), false);
		await pi.session.setModel(pi.model("claude"));
		await reopen();
		await pi.session.setModel(pi.model("gemini"));
		assert.equal(offered(), false);
	});

	it("comes back on Gemini in a session opened again on another model", async () => {
		fake.answer = says;
		await open("gemini");
		await pi.prompt("one");
		await pi.session.setModel(pi.model("claude"));
		await pi.prompt("two");
		await reopen();
		assert.equal(offered(), false);
		await pi.session.setModel(pi.model("gemini"));
		assert.equal(offered(), true);
	});

	it("comes back when the session was closed before a message followed the switch to Gemini", async () => {
		fake.answer = says;
		await open("gemini");
		await pi.prompt("one");
		await pi.session.setModel(pi.model("claude"));
		await pi.prompt("two");
		await pi.session.setModel(pi.model("gemini"));
		await reopen();
		assert.equal(pi.session.model?.id, "gemini");
		assert.equal(offered(), true);
		const entries = pi.session.sessionManager.getEntries().length;
		await reopen();
		assert.equal(offered(), true);
		assert.equal(pi.session.sessionManager.getEntries().length, entries);
		await pi.prompt("three");
		switchOff();
		await pi.prompt("four");
		await reopen();
		assert.equal(offered(), false);
	});

	it("stays off when switched off right after the switch to Gemini", async () => {
		fake.answer = says;
		await open("gemini");
		await pi.prompt("one");
		await pi.session.setModel(pi.model("claude"));
		await pi.prompt("two");
		await pi.session.setModel(pi.model("gemini"));
		switchOff();
		await pi.prompt("three");
		await reopen();
		assert.equal(offered(), false);
	});

	it("stays off when switched off in a session whose first message was on another model", async () => {
		fake.answer = says;
		await open("gemini");
		await pi.session.setModel(pi.model("claude"));
		await pi.prompt("one");
		await reopen("gemini");
		assert.equal(offered(), true);
		await pi.prompt("two");
		switchOff();
		await pi.prompt("three");
		await reopen();
		assert.equal(offered(), false);
	});

	it("leaves a session that never had the tool as it is", async () => {
		fake.answer = says;
		await open("claude");
		await pi.prompt("one");
		const entries = pi.session.sessionManager.getEntries();
		assert.ok(entries.every(({ type }) => type !== "custom"));
		await reopen();
		assert.equal(pi.session.sessionManager.getEntries().length, entries.length);
		assert.equal(offered(), false);
		await pi.session.setModel(pi.model("gemini"));
		assert.equal(offered(), true);
	});

	it("follows the model when the user goes to another place in the tree", async () => {
		fake.answer = says;
		await open("claude");
		await pi.prompt("one");
		await pi.session.setModel(pi.model("gemini"));
		await pi.prompt("two");
		await pi.session.setModel(pi.model("claude"));
		await pi.prompt("three");
		const onClaude = pi.session.sessionManager.getLeafId()!;
		await pi.session.setModel(pi.model("gemini"));
		await pi.prompt("four");
		assert.equal(offered(), true);
		await pi.session.navigateTree(onClaude);
		assert.equal(offered(), pi.session.model?.id === "gemini");
		await pi.session.setModel(pi.model("claude"));
		assert.equal(offered(), false);
		await pi.session.setModel(pi.model("gemini"));
		assert.equal(offered(), true);
	});
});

describe("direct pages and provider hits", () => {
	it("offers web_fetch even without native search and does not consult a model", async () => {
		await open("chat");
		assert.ok(pi.session.getActiveToolNames().includes("web_fetch"));
		const tool = pi.session.getToolDefinition("web_fetch")!;
		const context = pi.session.extensionRunner.createContext();
		const result = await tool.execute("1", { urls: ["http://localhost/"] }, undefined, undefined, context as never);
		assert.match(JSON.stringify(result.content), /public hosts/);
		assert.equal(fake.seen.length, 0);
	});
	it("calls Chrome through pi, but refuses a personal tab in a noninteractive session", async () => {
		pi = await piSession(fake, "claude", undefined, {
			command: process.execPath,
			args: [fileURLToPath(new URL("../chrome.mjs", import.meta.url))],
		});
		const urls = ["https://1.1.1.1/#story"];
		const unused = () => assert.fail("unexpected search");
		calling("web_fetch", { urls, mode: "chrome" }, unused);
		const [refused] = await pi.prompt("read personal");
		assert.match(refused!.text, /interactive approval/);
		calling("web_fetch", { urls, mode: "browser", keyword: "正文" }, unused);
		const [found] = await pi.prompt("read temporary");
		assert.match(found!.text, /Match at .*浏览器正文/s);
	});
	it("exposes resultsOnly, returns Anthropic hits and never streams generated prose", async () => {
		await open("claude");
		const updates: string[] = [];
		pi.session.subscribe((event) => {
			if (event.type === "tool_execution_update") updates.push(event.partialResult.content[0].text);
		});
		calling("web_search", { query: "test", resultsOnly: true }, (_seen, response) => stream(response, claudeSearch));
		const [result] = await pi.prompt("go");
		assert.equal(result!.isError, false);
		assert.equal(result!.details.resultCount, 2);
		assert.match(result!.text, /1\. Node releases .*\n {3}Node 26 is LTS\.\n2\. Other/);
		assert.doesNotMatch(updates.join(""), /Node 26 is LTS/);
	});
});
