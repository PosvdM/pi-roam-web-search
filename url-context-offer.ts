// Whether the session's agents are offered `url_context`: while the main conversation's model supports it.
//
// Roam gives a session's tools to all its conversations alike, and tools are the start of what a provider caches of a
// prompt. So the main conversation's model alone decides: a subagent or a branch on another model comes and goes
// without changing the list, which would have the main conversation's whole prompt written to the cache again. A
// subagent on Gemini under a Claude main conversation still reads addresses through `web_search`'s `urls`.
//
// A model's protocol comes from its definition, which the server gives the session's own worker (`SessionModels`). As in
// Roam's own reader of them (its providers plugin's `models-in-use.ts`), one reconciliation (`sync`) works from what is
// known now, and `ready` waits for a reading made for what is known now: the harness calls it beside the part's effect,
// in no order, and an earlier reading would let the first request go without the tool.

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

/** The session's models as held, with what they said last (`providers` undefined: nothing yet). */
type Held = {
	readonly models: Reference<typeof SessionModels>;
	readonly context: Context;
	providers: readonly ProviderId[] | undefined;
	complete: boolean;
};

type HeldProvider = InterfaceHeld<typeof ModelProvider>;

/** Roam's refusal of a model its provider doesn't offer: no failure to report. */
const NOT_OFFERED = "pi.providers.not-offered";

export class UrlContextOffer {
	readonly #settings: () => SessionSettings | undefined | null;
	readonly #publish: (offered: boolean) => void;
	#held: Held | undefined;
	/** The model providers the agents hold, for their model lists. */
	#things: readonly HeldProvider[] = [];
	/** The model provider whose list is followed: the main model's. */
	#followed: { readonly ref: HeldProvider["ref"]; readonly stop: () => void } | undefined;
	/** Counts what may change a definition: another list of providers, another list of the provider's models. */
	#version = 0;
	/** What the reading under way, and the one published last, were made for (`#question`). */
	#asked: string | undefined;
	#answered: string | undefined;
	readonly #waiters = new Set<() => void>();

	/** `publish` is told each answer. */
	constructor(settings: () => SessionSettings | undefined | null, publish: (offered: boolean) => void) {
		this.#settings = settings;
		this.#publish = publish;
	}

	/** Follows the models of the session of `objects` until `context` ends (a part's effect). */
	attach(objects: SessionObjects, context: Context): void {
		this.follow(
			hold(SessionModels, { workspace: objects.here.info.value.workspace, agents: "own" }, context),
			context,
		);
	}

	/** Follows `models` until `context` ends. */
	follow(models: Reference<typeof SessionModels>, context: Context): void {
		const held: Held = { models, context, providers: undefined, complete: false };
		this.#held = held;
		this.#asked = undefined;
		this.#answered = undefined;
		context.abortSignal?.addEventListener(
			"abort",
			() => {
				if (this.#held === held) this.#held = undefined;
			},
			{ once: true },
		);
		follow(models.providers, context, (providers) => {
			held.providers = providers;
			this.#changed();
		});
		follow(models.complete, context, (complete) => {
			held.complete = complete;
			this.sync();
		});
		this.sync();
	}

	/** The model providers the agents hold now. */
	hold(things: readonly HeldProvider[]): void {
		this.#things = things;
		this.sync();
	}

	/** Reads the main model's definition where what is known now asks for another reading. */
	sync(): void {
		const choice = mainModelOf(this.#settings());
		this.#follow(choice?.provider);
		const held = this.#held;
		if (held === undefined) return;
		const question = this.#question(choice);
		if (question === this.#answered || question === this.#asked) return;
		if (choice === undefined) {
			this.#answer(question, false);
			return;
		}
		if (held.providers?.includes(choice.provider) !== true) {
			// Not listed: still loading, or gone once the list is complete.
			this.#asked = undefined;
			if (held.providers !== undefined && held.complete) this.#answer(question, false);
			return;
		}
		this.#asked = question;
		void this.#supported(held, choice).then((offered) => {
			// Another reading, or another hold, took over meanwhile.
			if (this.#held === held && this.#asked === question) this.#answer(question, offered);
		});
	}

	/** Resolves once the answer is for the settings and models as they are now; rejects when `context` ends first. */
	async ready(context: Context): Promise<void> {
		// The settings' change may reach this object after the harness asks.
		this.sync();
		while (this.#held === undefined || this.#answered !== this.#question(mainModelOf(this.#settings())))
			await this.#next(context);
	}

	#question(choice: ModelChoice | undefined): string {
		return choice === undefined ? "none" : JSON.stringify([choice.provider, choice.model, this.#version]);
	}

	#answer(question: string, offered: boolean): void {
		this.#asked = undefined;
		this.#answered = question;
		this.#publish(offered);
		this.#wake();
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
		this.#followed = { ref, stop: cancel };
		// The first frame counts too: the list may have changed since the definition was read.
		for (const member of [ref.models, ref.modelsRefreshedAt] as readonly Watchable<unknown>[])
			follow(member, context, () => this.#changed());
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

/** Tells `seen` each value of `member` until `context` ends. */
function follow<T>(member: Watchable<T>, context: Context, seen: (value: T) => void): void {
	member.watch(context).then(
		(watch) => {
			// A watch made as its context ended is stopped already.
			if (context.abortSignal?.aborted === true) return;
			seen(watch.value);
			watch.start(async (call) => {
				if (call.kind === "value") seen(call.value);
			});
		},
		// The hold ended before a value: nothing to follow.
		() => undefined,
	);
}
