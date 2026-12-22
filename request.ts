// One search with the current model, sent by Roam's own request code.
//
// The call goes through the harness's `Models`, as a chat request does, so every kind of model provider works the same
// way and its login, address, headers and `compat` are Roam's to apply: nothing here reads a key or builds an address.
// Three of pi-ai's request options do the rest: `onPayload` puts the search in place of the body pi-ai built,
// `onProviderStreamEvent` hands over the provider's own events (pi-ai's answer drops the sources), and `fetch` watches
// the request, to know the values to keep out of errors and to give an HTTP error's text whole. The address is always
// the one the provider's request code built, and its own checks of it hold: a provider whose search is only at another
// route than its models' (DeepSeek, Ollama Cloud) is not supported.

import type { Api, Model } from "@earendil-works/pi-roam/v1";
import type { Models, Usage } from "@earendil-works/pi-roam/v1/worker";
import type { Adapter, Ask } from "./native/adapter.ts";
import { httpError } from "./native/adapter.ts";
import { anthropicSearch } from "./native/anthropic.ts";
import { googleSearch } from "./native/google.ts";
import { providerKindOf } from "./native/kinds.ts";
import { openAISearch } from "./native/openai.ts";
import { Secrets } from "./native/secrets.ts";
import type { ProviderKind, Raw, StreamResult } from "./native/types.ts";

/** How long the provider may take to start answering: a search can run for minutes before its first byte. */
const TIMEOUT_MS = 15 * 60_000;

/** The current model has no search tool the plugin knows; nothing was sent. */
export class UnsupportedModel extends Error {}

/** A finished search, with what it cost. */
export type Found = { readonly result: StreamResult; readonly usage: Usage };

const LABELS: Record<ProviderKind, string> = {
	anthropic: "Anthropic",
	google: "Google",
	openai: "OpenAI",
	unsupported: "Provider",
	xai: "xAI",
};

/** How `model` is asked: `model` as the request code hands it over, under pi-ai's own provider id. */
function chosenFor(model: Model<Api>, ask: Ask): Adapter {
	switch (providerKindOf(model)) {
		case "anthropic":
			return anthropicSearch(model, ask);
		case "google":
			return googleSearch(ask);
		case "openai":
		case "xai":
			return openAISearch(model, ask);
		case "unsupported":
			throw new UnsupportedModel();
	}
}

/**
 * Asks `model` (of `models`) as `ask` says. Rejects with `UnsupportedModel` before anything is sent, with the signal's
 * reason once it is aborted, and else with what went wrong, no key in it. `session` is the session's id, which
 * OpenCode's gateway routes by.
 */
export async function searchWith(models: Models, model: Model<Api>, ask: Ask, session: string): Promise<Found> {
	if (providerKindOf(model) === "unsupported") throw new UnsupportedModel();
	const secrets = new Secrets();
	let chosen: Adapter | undefined;
	let label = LABELS.unsupported;
	// The first thing that went wrong here, kept as it is: pi-ai turns what a callback throws into its own error's text.
	let failure: { readonly error: unknown } | undefined;
	const kept = async <T>(run: () => T | Promise<T>): Promise<T> => {
		try {
			return await run();
		} catch (error) {
			failure ??= { error };
			throw error;
		}
	};
	const message = await models
		.stream(
			model,
			{ messages: [{ role: "user", content: ask.query, timestamp: Date.now() }] },
			{
				signal: ask.signal,
				sessionId: session,
				cacheRetention: "none",
				transport: "sse",
				timeoutMs: TIMEOUT_MS,
				maxRetries: 0,
				onPayload: (built: unknown, sent: Model<Api>) =>
					kept(() => {
						label = LABELS[providerKindOf(sent)];
						chosen = chosenFor(sent, ask);
						return chosen.payload(built);
					}),
				onProviderStreamEvent: (event: Raw) => kept(() => chosen?.event(event)),
				fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
					kept(async () => {
						const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
						secrets.learn(headers);
						const response = await fetch(input, init);
						// A redirect is the provider's request code's to follow or refuse.
						if (response.status >= 400) throw await httpError(label, response);
						return response;
					}),
			},
		)
		.result();
	ask.signal.throwIfAborted();
	if (failure !== undefined) {
		if (failure.error instanceof UnsupportedModel) throw failure.error;
		throw new Error(secrets.redact(textOf(failure.error)));
	}
	if (chosen === undefined || message.stopReason === "error" || message.stopReason === "aborted")
		throw new Error(secrets.redact(message.errorMessage ?? "The provider ended the search without an answer."));
	return { result: await chosen.result(), usage: message.usage };
}

/** An error's text, with its cause's (a transport's own error says only "fetch failed"). */
function textOf(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}
