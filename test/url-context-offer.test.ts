// When the offer answers, and for which conversation's model. The harness's side is played here, to choose what comes
// first: the effect, the wait for readiness, the models or the settings.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT, type Context, PluginError, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import type { Raw } from "../native/types.ts";
import { mainModelOf, UrlContextOffer } from "../url-context-offer.ts";

const choice = (model: string): Raw => ({ provider: "p", model, thinking: "off" });
const CLAUDE = choice("claude");
const GEMINI = choice("gemini");
const settingsOn = (model: Raw, conversations: Record<string, Raw> = {}): SessionSettings =>
	({
		known: true,
		ended: false,
		main: "1",
		model,
		location: null,
		conversations: new Map(Object.entries(conversations)),
	}) as Raw;

/** A value told to those who watch it, as a reference's member. */
class Member<T> {
	value: T;
	readonly #watches = new Set<{ seen?: (call: Raw) => unknown; end: (end: Raw) => void }>();
	constructor(value: T) {
		this.value = value;
	}
	/** How many follow it now. */
	get followed(): number {
		return this.#watches.size;
	}
	async watch(context: Context): Promise<Raw> {
		const closed = Promise.withResolvers<Raw>();
		const watch: { seen?: (call: Raw) => unknown; end: (end: Raw) => void } = {
			end: (end) => {
				this.#watches.delete(watch);
				closed.resolve(end);
			},
		};
		this.#watches.add(watch);
		context.abortSignal?.addEventListener("abort", () => watch.end({ kind: "aborted" }));
		return {
			value: this.value,
			closed: closed.promise,
			start: (seen: (call: Raw) => unknown) => {
				watch.seen = seen;
			},
		};
	}
	set(value: T) {
		this.value = value;
		for (const { seen } of this.#watches) seen?.({ kind: "value", value });
	}
	/** Its source ends. */
	end() {
		for (const watch of [...this.#watches]) watch.end({ kind: "ended" });
	}
}

let settings: SessionSettings | undefined;
let offered: boolean[];
let providers: Member<string[]>;
let complete: Member<boolean>;
let rows: Member<Raw>;
/** Each definition asked for, waiting for its answer. */
let asked: { model: string; answer: (api: string) => void; refuse: (error: Error) => void }[];
let offer: UrlContextOffer;

const models = () => ({
	providers,
	complete,
	definition: ({ model }: Raw) =>
		new Promise((resolve, reject) => {
			asked.push({ model, answer: (api) => resolve({ id: model, provider: "p", api }), refuse: reject });
		}),
});
const attach = (context: Context = BACKGROUND_CONTEXT) => offer.follow(() => models() as Raw, context);
const things = () => [{ thing: "p", ref: { models: rows, modelsRefreshedAt: new Member({ kind: "never" }) } }] as Raw;
/** Lets every promise under way go on. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
/** Whether `ready` has answered. */
const waiting = () => {
	const wait = { over: false };
	offer.ready(BACKGROUND_CONTEXT).then(() => {
		wait.over = true;
	});
	return wait;
};

beforeEach(() => {
	settings = settingsOn(GEMINI);
	offered = [];
	providers = new Member(["p"]);
	complete = new Member(true);
	rows = new Member({ rows: [] });
	asked = [];
	offer = new UrlContextOffer(
		() => settings,
		(now) => offered.push(now),
	);
	offer.want(true);
});

describe("the main conversation's model", () => {
	it("is its own choice, else the session's; no other conversation's counts", () => {
		assert.equal(mainModelOf(settingsOn(CLAUDE, { 2: { model: GEMINI, name: "helper" } })), CLAUDE);
		assert.equal(mainModelOf(settingsOn(GEMINI, { 2: { model: CLAUDE } })), GEMINI);
		assert.equal(mainModelOf(settingsOn(CLAUDE, { 1: { model: GEMINI } })), GEMINI);
		assert.equal(mainModelOf(undefined), undefined);
	});
});

describe("readiness", () => {
	it("waits for the reading, asked before the effect as after it", async () => {
		const wait = waiting();
		await settle();
		assert.equal(wait.over, false);
		attach();
		await settle();
		assert.equal(wait.over, false);
		asked.at(-1)!.answer("google-generative-ai");
		await settle();
		assert.equal(wait.over, true);
		assert.deepEqual(offered, [true]);
	});

	it("waits for a provider that is still loading", async () => {
		providers = new Member([]);
		complete = new Member(false);
		attach();
		const wait = waiting();
		await settle();
		assert.equal(wait.over, false);
		providers.set(["p"]);
		complete.set(true);
		await settle();
		asked.at(-1)!.answer("google-generative-ai");
		await settle();
		assert.equal(wait.over, true);
		assert.deepEqual(offered, [true]);
	});

	it("is for the settings as they are, though nobody told of their change", async () => {
		settings = settingsOn(CLAUDE);
		attach();
		await settle();
		asked.at(-1)!.answer("anthropic-messages");
		await settle();
		settings = settingsOn(GEMINI);
		const wait = waiting();
		await settle();
		assert.equal(wait.over, false);
		asked.at(-1)!.answer("google-generative-ai");
		await settle();
		assert.equal(wait.over, true);
		assert.deepEqual(offered, [false, true]);
	});

	it("ends with the call's context", async () => {
		const stop = new AbortController();
		const wait = offer.ready(withAbortSignal(stop.signal, BACKGROUND_CONTEXT));
		stop.abort(new Error("stopped by the test"));
		await assert.rejects(wait, /stopped by the test/);
	});

	it("needs no model", async () => {
		settings = settingsOn(null);
		attach();
		await offer.ready(BACKGROUND_CONTEXT);
		assert.deepEqual(offered, [false]);
	});
});

it("reads the model again when its provider's list changes", async () => {
	attach();
	offer.hold(things());
	await settle();
	asked.at(-1)!.refuse(new PluginError("pi.providers.not-offered" as Raw, "not offered"));
	await settle();
	assert.deepEqual(offered, [false]);
	rows.set({ rows: [{ model: "gemini" }] });
	await settle();
	asked.at(-1)!.answer("google-generative-ai");
	await settle();
	assert.deepEqual(offered, [false, true]);
});

it("doesn't read again for a subagent's model", async () => {
	settings = settingsOn(CLAUDE);
	attach();
	await settle();
	const readings = asked.length;
	settings = settingsOn(CLAUDE, { 2: { model: GEMINI, name: "helper" } });
	offer.sync();
	await settle();
	assert.equal(asked.length, readings);
});

describe("a reading that comes back late", () => {
	const read = (model: string) => asked.findLast((one) => one.model === model)!;

	it("says nothing once the main conversation is back on the model before", async () => {
		attach();
		await settle();
		read("gemini").answer("google-generative-ai");
		await settle();
		settings = settingsOn(CLAUDE);
		offer.sync();
		const wait = waiting();
		settings = settingsOn(GEMINI);
		offer.sync();
		read("claude").answer("anthropic-messages");
		await settle();
		read("gemini").answer("google-generative-ai");
		await settle();
		assert.equal(wait.over, true);
		assert.ok(!offered.includes(false), `published ${offered}`);
	});

	it("says nothing for settings that changed without a word here", async () => {
		attach();
		await settle();
		read("gemini").answer("google-generative-ai");
		await settle();
		settings = settingsOn(CLAUDE);
		offer.sync();
		settings = settingsOn(GEMINI);
		read("claude").answer("anthropic-messages");
		await settle();
		assert.ok(!offered.includes(false), `published ${offered}`);
	});
});

describe("what is followed", () => {
	it("is let go when the part's effect ends", async () => {
		const stop = new AbortController();
		attach(withAbortSignal(stop.signal, BACKGROUND_CONTEXT));
		offer.hold(things());
		await settle();
		assert.deepEqual([providers.followed, complete.followed, rows.followed], [1, 1, 1]);
		stop.abort(new Error("the effect ended"));
		assert.deepEqual([providers.followed, complete.followed, rows.followed], [0, 0, 0]);
	});

	it("is let go while the tool isn't wanted, which nothing waits for, and followed again after", async () => {
		attach();
		offer.hold(things());
		await settle();
		asked.at(-1)!.answer("google-generative-ai");
		await settle();
		offer.want(false);
		assert.deepEqual([providers.followed, complete.followed, rows.followed], [0, 0, 0]);
		await offer.ready(BACKGROUND_CONTEXT);
		offer.want(true);
		const wait = waiting();
		await settle();
		assert.equal(wait.over, false);
		assert.deepEqual([providers.followed, complete.followed, rows.followed], [1, 1, 1]);
		asked.at(-1)!.answer("google-generative-ai");
		await settle();
		assert.equal(wait.over, true);
		assert.deepEqual(offered, [true, false, true]);
	});

	it("doesn't keep a call waiting once it ended, and is held anew for the next", async () => {
		providers = new Member([]);
		complete = new Member(false);
		attach();
		const wait = waiting();
		await settle();
		assert.equal(wait.over, false);
		providers.end();
		await settle();
		assert.equal(wait.over, true);
		assert.deepEqual(offered, [false]);
		providers = new Member(["p"]);
		complete = new Member(true);
		const next = waiting();
		await settle();
		asked.at(-1)!.answer("google-generative-ai");
		await settle();
		assert.equal(next.over, true);
		assert.deepEqual(offered, [false, true]);
	});

	it("doesn't keep a call waiting when it can't be followed at all", async () => {
		complete = new Member(false);
		providers = new Member([]);
		providers.watch = async () => {
			throw new Error("the source ended");
		};
		attach();
		const wait = waiting();
		await settle();
		assert.equal(wait.over, true);
	});
});
