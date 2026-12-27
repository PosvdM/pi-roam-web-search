// The plugin in a real server with a real session worker, installed as people install it (its folder, without
// node_modules, in the Pi's plugin root). Two compatible endpoints from models.json are one provider on this machine,
// which plays the conversation's model as well as its search.

import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	idOf,
	type PiRoamPrincipal,
	Request,
	RequestInbox,
	type SessionId,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { type ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner, type TestServer, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { WebToolsKind } from "../contract.ts";
import type { Raw } from "../native/types.ts";
import {
	claudeCall,
	claudeSays,
	claudeSearch,
	type FakeProvider,
	fakeProvider,
	geminiSearch,
	type Seen,
	stream,
} from "./fake-provider.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const KEY = "sk-session-0123456789";

let fake: FakeProvider;
let t: TestServer;
before(async () => {
	fake = await fakeProvider((seen, response) => {
		if (seen.path.startsWith("/v1beta/")) return stream(response, geminiSearch);
		const { tools = [], messages } = seen.body;
		if (tools.some((tool: Raw) => tool.type === "web_search_20260209")) return stream(response, claudeSearch);
		const asked = JSON.stringify(messages.at(-1));
		if (asked.includes("tool_result")) return stream(response, claudeSays("Done."));
		return stream(response, claudeCall("web_search", { query: "node lts?" }));
	});
	const dataDir = await mkdtemp(join(tmpdir(), "pi-roam-web-search-"));
	const chrome = { command: process.execPath, args: [join(ROOT, "test", "chrome.mjs")], cwd: ROOT };
	await writeFile(
		join(dataDir, "mcp.json"),
		JSON.stringify({ mcpServers: { "chrome-blank": chrome, "chrome-mine": chrome } }),
	);
	const installed = join(dataDir, "plugins", "pi-roam-web-search");
	await mkdir(installed, { recursive: true });
	await cp(ROOT, installed, {
		recursive: true,
		filter: (path) => !["node_modules", ".git", "test"].includes(basename(path)),
	});
	const model = { contextWindow: 100_000, maxTokens: 9000 };
	await writeFile(
		join(dataDir, "models.json"),
		JSON.stringify({
			providers: {
				claude: {
					api: "anthropic-messages",
					baseUrl: fake.url,
					apiKey: KEY,
					headers: { "x-gateway-pass": "configured-header" },
					models: [{ id: "claude-test", ...model }],
				},
				gemini: {
					api: "google-generative-ai",
					baseUrl: `${fake.url}/v1beta`,
					apiKey: KEY,
					models: [{ id: "gemini-test", ...model }],
				},
			},
		}),
	);
	// The SSH plugin reports on every start that Windows has no SSH hosts yet.
	t = await testServer({ dataDir, leaveOut: ["ssh"] }, context);
});
after(async () => {
	await t?.close(context);
	await fake?.close();
});

const asServer = <T>(run: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) => t.host.root(run, context);

/** The model provider models.json's entry `name` became. */
const providerNamed = (name: string): Promise<ProviderId> =>
	asServer(async (ctx) => {
		const pi = await (await ctx.get(Things, {})).pi({}, ctx);
		const models = await ctx.get(SessionModels, { workspace: pi, agents: "new" });
		const named = (rows: readonly { provider: ProviderId; name: string }[]) => rows.find((row) => row.name === name);
		const list = await until(models.listed, ({ rows }) => named(rows) !== undefined, within(`provider ${name}`, ctx));
		return named(list.rows)!.provider;
	});

/** A new session on `model`. */
async function sessionOn(model: ModelChoice): Promise<SessionId> {
	const by = await owner(t, context);
	return asServer(async (ctx) => {
		const things = await ctx.get(Things, {});
		const author = { kind: "person", person: by.person } as const;
		const pi = await things.pi({}, ctx);
		const input = { model };
		const made = await makeWorkspace(things, SessionWorkspace, { workspace: pi, name: "S", input, by: author }, ctx);
		return sessionOf(made.workspace);
	});
}

/** Sends "Go." to `session` and waits for its answer. */
async function converse(session: SessionId): Promise<string> {
	const by = await owner(t, context);
	return asServer(async (ctx) => {
		const control = await ctx.get(SessionControl, { session });
		const author = { kind: "person", person: by.person, name: by.name } as const;
		await control.send({ text: "Go.", author, requestId: uuidv7() }, ctx);
		for (;;) {
			const { answers, working } = (await control.answer({}, ctx)) as Raw;
			if (!working && answers.length > 0) return JSON.stringify(answers);
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	});
}

/** Chooses `model` for `session`, as its owner does in the picker. */
async function choose(session: SessionId, model: ModelChoice): Promise<void> {
	await (await t.client(await owner(t, context), context)).root(async (ctx) => {
		const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
		const { rows } = await until(things.list, (list) => list.rows.length > 0, within("the agent thing", ctx));
		const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, rows[0]!)! });
		await withTicks(agent, "configure")!.setModel({ model }, ctx);
	}, context);
}

const toolNames = ({ body }: Seen): string[] =>
	body.tools.flatMap((tool: Raw) => tool.functionDeclarations?.map(({ name }: Raw) => name) ?? [tool.name]);

it("searches with the conversation's model and login, and offers url_context only where it works", async () => {
	const claude = {
		provider: await providerNamed("claude"),
		model: ids.model("claude-test"),
		thinking: "off",
	} as const;
	const session = await sessionOn(claude);
	assert.match(await converse(session), /Done\./);
	const [asked, searched, answered] = fake.seen;
	assert.equal(fake.seen.length, 3);
	assert.ok(toolNames(asked!).includes("web_search"));
	assert.ok(toolNames(asked!).includes("web_fetch"));
	assert.ok(!toolNames(asked!).includes("url_context"));
	assert.equal(searched!.body.model, "claude-test");
	assert.equal(searched!.headers["x-api-key"], KEY);
	assert.equal(searched!.headers["x-gateway-pass"], "configured-header");
	const result = JSON.stringify(answered!.body.messages.at(-1));
	assert.match(result, /Node 26 is LTS\.\[1\].*## Sources.*nodejs\.org\/en\/about\/releases/);

	fake.seen.length = 0;
	const gemini = {
		provider: await providerNamed("gemini"),
		model: ids.model("gemini-test"),
		thinking: "off",
	} as const;
	await choose(session, gemini);
	await converse(session);
	const offered = toolNames(fake.seen[0]!);
	assert.ok(offered.includes("web_search") && offered.includes("url_context") && offered.includes("web_fetch"));
	assert.deepEqual(t.errors, []);
});

/** Turns `tool` on or off for the whole Pi. */
async function switchTool(tool: "web_search" | "url_context" | "web_fetch", on: boolean): Promise<void> {
	const by = await owner(t, context);
	await (await t.client(by, context)).root(async (ctx) => {
		const pi = await asServer(async (server) => (await server.get(Things, {})).pi({}, server));
		const things = await ctx.get(ThingsList, { workspace: pi, kind: WebToolsKind.name, from: "" });
		const { rows } = await until(things.list, (list) => list.rows.length > 0, within("the seeded thing", ctx));
		const seeded = await ctx.get(WebToolsKind.contract, { workspace: pi, thing: idOf(WebToolsKind, rows[0]!)! });
		await withTicks(seeded, "edit")!.switchTool({ tool, on }, ctx);
	}, context);
}

it("uses the temporary browser and waits for a new decision on each personal tab read", async () => {
	const claude = {
		provider: await providerNamed("claude"),
		model: ids.model("claude-test"),
		thinking: "off",
	} as const;
	const usual = fake.answer;
	try {
		for (const decision of [undefined, false, true]) {
			const session = await sessionOn(claude);
			fake.seen.length = 0;
			fake.answer = ({ body }, response) =>
				stream(
					response,
					JSON.stringify(body.messages.at(-1)).includes("tool_result")
						? claudeSays("done")
						: claudeCall("web_fetch", {
								urls: ["https://1.1.1.1/#story"],
								mode: decision === undefined ? "browser" : "chrome",
							}),
				);
			const end = converse(session);
			if (decision !== undefined) {
				await (await t.client(await owner(t, context), context)).root(async (ctx) => {
					const inbox = await ctx.get(RequestInbox, {});
					const deadline = Date.now() + 15000;
					while (Date.now() < deadline) {
						const row = (await inbox.page({ closed: false, limit: 10 }, ctx)).rows.find(
							(r) => r.type === "posvdm.web-search.chrome-read",
						);
						if (row) {
							const request = await ctx.get(Request, { request: row.request });
							await withTicks(request, "respond")!.answer({ answer: { allow: decision } }, ctx);
							return;
						}
						if (fake.seen.length > 1) break;
						await new Promise((r) => setTimeout(r, 100));
					}
					assert.fail(
						`Missing Chrome approval: ${JSON.stringify(fake.seen.at(-1)?.body.messages.at(-1)).slice(-400)}`,
					);
				}, context);
			}
			await end;
			const result = JSON.stringify(fake.seen.at(-1)?.body.messages.at(-1));
			assert.match(result, decision === false ? /not approved/ : /浏览器正文/);
			assert.doesNotMatch(result, /private.example/);
		}
	} finally {
		fake.answer = usual;
	}
});

it("gives no tool a place switched off", async () => {
	await switchTool("web_search", false);
	fake.seen.length = 0;
	const gemini = {
		provider: await providerNamed("gemini"),
		model: ids.model("gemini-test"),
		thinking: "off",
	} as const;
	const session = await sessionOn(gemini);
	/** The tools offered in `session`'s next request. */
	const offeredNow = async () => {
		fake.seen.length = 0;
		await converse(session);
		return toolNames(fake.seen[0]!).filter((name) => /^(web_search|url_context|web_fetch)$/.test(name));
	};
	assert.deepEqual((await offeredNow()).sort(), ["url_context", "web_fetch"]);
	await switchTool("web_fetch", false);
	assert.deepEqual(await offeredNow(), ["url_context"]);
	await switchTool("url_context", false);
	assert.deepEqual(await offeredNow(), []);
	await switchTool("url_context", true);
	assert.deepEqual(await offeredNow(), ["url_context"]);
});

it("doesn't search again after a restart: the agent hears that the search was interrupted", async () => {
	const claude = {
		provider: await providerNamed("claude"),
		model: ids.model("claude-test"),
		thinking: "off",
	} as const;
	await switchTool("web_search", true);
	const usual = fake.answer;
	const searches = () => fake.seen.filter(({ body }) => body.tools?.[0]?.type === "web_search_20260209").length;
	const isSearch = ({ body }: Seen) => body.tools?.[0]?.type === "web_search_20260209";
	fake.seen.length = 0;
	let searching: () => void = () => {};
	const reached = new Promise<void>((resolve) => {
		searching = resolve;
	});
	// The search never answers.
	fake.answer = (seen, response) => (isSearch(seen) ? searching() : usual(seen, response));
	const session = await sessionOn(claude);
	const answered = converse(session).catch(() => undefined);
	await reached;
	await t.restart(context);
	await answered;
	const until = Date.now() + 30_000;
	while (!fake.seen.some(({ body }) => JSON.stringify(body.messages?.at(-1)).includes("tool_result"))) {
		assert.ok(Date.now() < until, "the conversation went on");
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	fake.answer = usual;
	assert.equal(searches(), 1);
	const told = fake.seen.find(({ body }) => JSON.stringify(body.messages?.at(-1)).includes("tool_result"));
	assert.match(JSON.stringify(told!.body.messages.at(-1)), /interrupted/i);
});
