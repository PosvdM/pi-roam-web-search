// Whether the session's agents are offered `url_context`: while a model the session uses supports it.
//
// Roam gives a session's tools to all its conversations alike, so the choice is the session's: its model, and those
// its conversations (subagents, branches) chose for themselves. In a session with both kinds of model the tool is
// offered to all, and a call from a conversation whose model doesn't support it says so.
//
// A model's protocol and address come from its definition, which the server gives the session's own worker
// (`SessionModels`); they are read again whenever the choices or the model providers change.

import type { Api, Context, Model, Reference } from "@earendil-works/pi-roam/v1";
import { reportError } from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { hold } from "@earendil-works/pi-roam/v1/worker";
import type { SessionObjects, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { supportsUrlContext } from "./native/kinds.ts";

/** The models `settings` name now: the session's and each conversation's own. */
export function choicesOf(settings: SessionSettings | undefined | null): ModelChoice[] {
	if (settings === undefined || settings === null || !settings.known) return [];
	const own = [...settings.conversations.values()].filter(({ archived }) => archived !== true);
	return [settings.model, ...own.map(({ model }) => model)].filter(
		(choice) => choice !== undefined && choice !== null,
	);
}

/** The session's models as held, and until when. */
type Held = { readonly models: Reference<typeof SessionModels>; readonly context: Context };

export class UrlContextOffer {
	readonly #settings: () => SessionSettings | undefined | null;
	readonly #publish: (offered: boolean) => void;
	#held: Held | undefined;
	/** The latest reading: an earlier one that ends later says nothing. */
	#reading: Promise<void> | undefined;

	/** `publish` is told each answer. */
	constructor(settings: () => SessionSettings | undefined | null, publish: (offered: boolean) => void) {
		this.#settings = settings;
		this.#publish = publish;
	}

	/** Follows the session's model providers until `context` ends (a part's effect). */
	async attach(objects: SessionObjects, context: Context): Promise<void> {
		const models = hold(SessionModels, { workspace: objects.here.info.value.workspace, agents: "own" }, context);
		const held: Held = { models, context };
		this.#held = held;
		context.abortSignal?.addEventListener("abort", () => {
			if (this.#held === held) this.#held = undefined;
		});
		for (const member of [models.providers, models.complete]) {
			const watch = await member.watch(context);
			watch.start(async (call) => {
				if (call.kind === "value") this.read();
			});
		}
		this.read();
	}

	/** Reads the models in use again. */
	read(): void {
		const held = this.#held;
		if (held === undefined) return;
		const reading = this.#supported(held).then((offered) => {
			if (this.#reading === reading && this.#held === held) this.#publish(offered);
		});
		this.#reading = reading;
	}

	/** Resolves once the latest reading is in. */
	async ready(): Promise<void> {
		for (let seen: Promise<void> | undefined; seen !== this.#reading; ) {
			seen = this.#reading;
			await seen;
		}
	}

	async #supported({ models, context }: Held): Promise<boolean> {
		const answers = await Promise.all(
			choicesOf(this.#settings()).map(async ({ provider, model }) => {
				try {
					// The session's own worker has `definition`: pi-ai's model, `unknown` in the contract.
					return supportsUrlContext((await models.definition!({ provider, model }, context)) as Model<Api>);
				} catch (error) {
					// Not offered now (its provider still loading, or gone): read again when the providers change.
					if (context.abortSignal?.aborted !== true && models.complete.value)
						reportError(`web-search: the definition of ${model}`, error, context);
					return false;
				}
			}),
		);
		return answers.includes(true);
	}
}
