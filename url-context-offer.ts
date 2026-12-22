// Whether the session's agents are offered `url_context`: while the main conversation's model supports it.
//
// Roam gives a session's tools to all its conversations alike, and tools are the start of what a provider caches of a
// prompt. So the main conversation's model alone decides: a subagent or a branch on another model comes and goes
// without changing the list, which would have the main conversation's whole prompt written to the cache again. A
// subagent on Gemini under a Claude main conversation still reads addresses through `web_search`'s `urls`.
//
// A model's protocol comes from its definition, which the server gives the session's own worker (`SessionModels`). As in
// Roam's own reader of them (its providers plugin's `models-in-use.ts`), one reconciliation (`sync`) works from what is
// known now. It keeps one reading, the one for what is known now: a change replaces it, and an answer that comes back for
// a replaced one says nothing. `ready` waits for the present one: the harness calls it beside the part's effect, in no
// order, and an earlier reading would let the first request go without the tool.
//
// Nothing is held or waited for while the tool isn't wanted (its switch off, the kind hidden). The harness runs a part's
// effect once, whatever the part gives later, so the effect only says where to read and `want` opens and closes.

import {
	type Api,
	BACKGROUND_CONTEXT,
	type Context,
	type Model,
	PluginError,
	type Reference,
	reportError,
	type Watchable,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { type ModelProvider, type ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { hold } from "@earendil-works/pi-roam/v1/worker";
import type { InterfaceHeld, SessionObjects, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { supportsUrlContext } from "./native/kinds.ts";

/** The main conversation's model as `settings` name it: its own choice, else the session's. */
export function mainModelOf(settings: SessionSettings | undefined | null): ModelChoice | undefined {
	if (settings === undefined || settings === null || !settings.known) return undefined;
	return settings.conversations.get(settings.main)?.model ?? settings.model ?? undefined;
}

/** Where the session's models are read, until `context` ends (the part's effect). */
type Source = { readonly open: (context: Context) => Reference<typeof SessionModels>; readonly context: Context };

/** The session's models as held, with what they said last (`providers` undefined: nothing yet). */
type Held = {
	readonly models: Reference<typeof SessionModels>;
	readonly context: Context;
	readonly stop: () => void;
	providers: readonly ProviderId[] | undefined;
	complete: boolean;
	/** They ended though nobody stopped them: nothing more is told. */
	ended: boolean;
};

/** The reading for what is known now: what it was made for, and whether its answer is published. */
type Reading = { readonly question: string; answered: boolean };

type HeldProvider = InterfaceHeld<typeof ModelProvider>;

/** Roam's refusal of a model its provider doesn't offer: no failure to report. */
const NOT_OFFERED = "pi.providers.not-offered";

export class UrlContextOffer {
	readonly #settings: () => SessionSettings | undefined | null;
	readonly #publish: (offered: boolean) => void;
	#source: Source | undefined;
	#wanted = false;
	#held: Held | undefined;
	/** The model providers the agents hold, for their model lists. */
	#things: readonly HeldProvider[] = [];
	/** The model provider whose list is followed: the main model's. */
	#followed: { readonly ref: HeldProvider["ref"]; readonly stop: () => void } | undefined;
	/** Counts what may change a definition: another list of providers, another list of the provider's models. */
	#version = 0;
	#reading: Reading | undefined;
	readonly #waiters = new Set<() => void>();

	/** `publish` is told each answer. */
	constructor(settings: () => SessionSettings | undefined | null, publish: (offered: boolean) => void) {
		this.#settings = settings;
		this.#publish = publish;
	}

	/** Reads the models of the session of `objects` until `context` ends (a part's effect). */
	attach(objects: SessionObjects, context: Context): void {
		const { workspace } = objects.here.info.value;
		this.follow((held) => hold(SessionModels, { workspace, agents: "own" }, held), context);
	}

	/** Reads the models `open` holds until `context` ends. */
	follow(open: Source["open"], context: Context): void {
		const source: Source = { open, context };
		this.#close();
		this.#source = source;
		context.abortSignal?.addEventListener(
			"abort",
			() => {
				if (this.#source !== source) return;
				this.#source = undefined;
				this.#close();
			},
			{ once: true },
		);
		this.sync();
	}

	/** Whether the tool may be offered at all; while not, it isn't, and nothing is followed. */
	want(wanted: boolean): void {
		if (this.#wanted === wanted) return;
		this.#wanted = wanted;
		if (wanted) this.sync();
		else {
			this.#close();
			this.#publish(false);
			this.#wake();
		}
	}

	/** The model providers the agents hold now. */
	hold(things: readonly HeldProvider[]): void {
		this.#things = things;
		this.sync();
	}

	/** Makes the reading the one for what is known now, starting it where that changed. */
	sync(): void {
		if (!this.#wanted || this.#source === undefined) return;
		this.#held ??= this.#open(this.#source);
		const held = this.#held;
		const choice = mainModelOf(this.#settings());
		this.#follow(choice?.provider);
		const listed = choice !== undefined && held.providers?.includes(choice.provider) === true;
		// Not listed: gone once the list is complete, or never coming once it ended; until then it is loading.
		const gone = held.ended || (held.providers !== undefined && held.complete);
		const question =
			choice === undefined
				? "none"
				: JSON.stringify([
						choice.provider,
						choice.model,
						this.#version,
						listed ? "listed" : gone ? "gone" : "loading",
					]);
		if (this.#reading?.question === question) return;
		const reading: Reading = { question, answered: false };
		this.#reading = reading;
		const answer = (offered: boolean) => {
			// The settings may have changed without a word here yet.
			this.sync();
			if (this.#reading !== reading) return;
			reading.answered = true;
			this.#publish(offered);
			this.#wake();
		};
		if (choice !== undefined && listed) void this.#supported(held, choice).then(answer);
		else if (choice === undefined || gone) answer(false);
	}

	/** Resolves once the answer is for the settings and models as they are now; rejects when `context` ends first. */
	async ready(context: Context): Promise<void> {
		// Models that ended are held anew, once per wait.
		if (this.#held?.ended === true) this.#close();
		for (;;) {
			// The settings' change may reach this object after the harness asks.
			this.sync();
			if (!this.#wanted || this.#reading?.answered === true) return;
			await this.#next(context);
		}
	}

	/** Holds the session's models from `source` and follows them. */
	#open(source: Source): Held {
		const { context, cancel } = withCancel(source.context);
		const held: Held = {
			models: source.open(context),
			context,
			stop: cancel,
			providers: undefined,
			complete: false,
			ended: false,
		};
		const ended = () => {
			held.ended = true;
			this.sync();
		};
		follow(
			held.models.providers,
			context,
			(providers) => {
				held.providers = providers;
				this.#changed();
			},
			ended,
		);
		follow(
			held.models.complete,
			context,
			(complete) => {
				held.complete = complete;
				this.sync();
			},
			ended,
		);
		return held;
	}

	/** Lets go of everything held; the answer published last stays. */
	#close(): void {
		this.#held?.stop();
		this.#held = undefined;
		this.#followed?.stop();
		this.#followed = undefined;
		this.#reading = undefined;
	}

	#changed(): void {
		this.#version++;
		this.sync();
	}

	/** Follows the model list of `provider` alone: a list is sent only while it is followed. */
	#follow(provider: ProviderId | undefined): void {
		const ref = this.#things.find(({ thing }) => thing === provider)?.ref;
		if (this.#followed?.ref === ref) return;
		this.#followed?.stop();
		this.#followed = undefined;
		if (ref === undefined) return;
		const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
		const followed = { ref, stop: cancel };
		this.#followed = followed;
		// Followed anew at the next sync, which its end doesn't ask for: a list that always ends would never rest.
		const ended = () => {
			cancel();
			if (this.#followed === followed) this.#followed = undefined;
		};
		// The first frame counts too: the list may have changed since the definition was read.
		for (const member of [ref.models, ref.modelsRefreshedAt] as readonly Watchable<unknown>[])
			follow(member, context, () => this.#changed(), ended);
	}

	async #supported({ models, context }: Held, { provider, model }: ModelChoice): Promise<boolean> {
		try {
			// The session's own worker has `definition`: pi-ai's model, `unknown` in the contract.
			return supportsUrlContext((await models.definition!({ provider, model }, context)) as Model<Api>);
		} catch (error) {
			// Not offered now: read again when the providers or their models change.
			if (context.abortSignal?.aborted !== true && !(error instanceof PluginError && error.code === NOT_OFFERED))
				reportError(`web-search: the definition of ${model}`, error, context);
			return false;
		}
	}

	#wake(): void {
		const waiters = [...this.#waiters];
		this.#waiters.clear();
		for (const wake of waiters) wake();
	}

	/** Resolves at the next answer; rejects once `context` is cancelled. */
	#next(context: Context): Promise<void> {
		return new Promise((resolve, reject) => {
			const signal = context.abortSignal;
			if (signal?.aborted === true) return reject(signal.reason);
			const wake = () => {
				signal?.removeEventListener("abort", abort);
				resolve();
			};
			const abort = () => {
				this.#waiters.delete(wake);
				reject(signal?.reason);
			};
			signal?.addEventListener("abort", abort, { once: true });
			this.#waiters.add(wake);
		});
	}
}

/** Tells `seen` each value of `member` until `context` ends, and `ended` when the member ends before. */
function follow<T>(member: Watchable<T>, context: Context, seen: (value: T) => void, ended: () => void): void {
	const stopped = () => context.abortSignal?.aborted === true;
	const end = () => {
		if (!stopped()) ended();
	};
	member.watch(context).then((watch) => {
		// A watch made as its context ended is stopped already.
		if (stopped()) return;
		void watch.closed.then(end);
		seen(watch.value);
		watch.start(async (call) => {
			if (call.kind === "value" && !stopped()) seen(call.value);
		});
	}, end);
}
