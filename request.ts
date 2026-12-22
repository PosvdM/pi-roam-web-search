// One search with the current model, sent by Roam's own request code.
//
// The call goes through the harness's `Models`, as a chat request does, so every kind of model provider works the same
// way and its login, address, headers and `compat` are Roam's to apply: nothing here reads a key or builds an address.
// Three of pi-ai's request options do the rest: `onPayload` puts the search in place of the body pi-ai built,
// `onProviderStreamEvent` hands over the provider's own events (pi-ai's answer drops the sources), and `fetch` watches
// the request, to know the values to keep out of errors, to give an HTTP error's text whole and to wait longer than
// Node does. Every response goes back to the provider's request code as it came: it may answer a refusal itself, by
// signing in again say, and only the call's final failure is told. The address is always
// the one the provider's request code built, and its own checks of it hold: a provider whose search is only at another
// route than its models' (DeepSeek, Ollama Cloud) is not supported.

import type { Api, Model } from "@earendil-works/pi-roam/v1";
import type { Models, Usage } from "@earendil-works/pi-roam/v1/worker";
import type { Adapter, Ask } from "./native/adapter.ts";
import { anthropicSearch } from "./native/anthropic.ts";
import { googleSearch } from "./native/google.ts";
import { providerKindOf } from "./native/kinds.ts";
import { openAISearch } from "./native/openai.ts";
import { patient, SILENCE_MS } from "./native/patience.ts";
import { Secrets } from "./native/secrets.ts";
import type { ProviderKind, Raw, StreamResult } from "./native/types.ts";

/** The longest error text shown, and how long the rest of a refusal's body is waited for. */
const ERROR_CHARS = 8000;
const REFUSAL_MS = 10_000;

/** The current model has no search tool the plugin knows; nothing was sent. */
export class UnsupportedModel extends Error {}

/** The search ended without any text to show; it cost what it cost. */
export class NoAnswer extends Error {
	readonly usage: Usage;
	constructor(message: string, usage: Usage) {
		super(message);
		this.usage = usage;
	}
}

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
	// What went wrong in a callback here, kept as it is: pi-ai turns it into its own error's text.
	let failure: { readonly error: unknown } | undefined;
	const kept = <T>(run: () => T): T => {
		try {
			return run();
		} catch (error) {
			failure ??= { error };
			throw error;
		}
	};
	// Why the latest request failed, for a call that ends with it; forgotten when the request code sends another.
	let refused: (() => Promise<string | undefined>) | undefined;
	// Ends what is left of the responses once the call is over.
	const over = new AbortController();
	const watched = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
		const request = input instanceof Request ? input : undefined;
		secrets.learn(request?.url ?? String(input), new Headers(init?.headers ?? request?.headers));
		refused = undefined;
		const signal = AbortSignal.any([over.signal, init?.signal ?? request?.signal ?? ask.signal]);
		let response: Response;
		try {
			response = await fetch(input, patient({ ...init, signal }));
		} catch (error) {
			refused = async () => textOf(error);
			throw error;
		}
		if (response.status >= 400) {
			const { status, statusText } = response;
			const body = response.clone().text();
			body.catch(() => {});
			refused = async () => {
				const text = await within(body, REFUSAL_MS, ask.signal);
				return text === undefined ? undefined : `${label} API error (${status}): ${text || statusText}`;
			};
		} else if (response.ok && chosen?.body !== undefined)
			chosen.body(
				response
					.clone()
					.text()
					.catch(() => undefined),
			);
		return response;
	};
	try {
		const message = await models
			.stream(
				model,
				{ messages: [{ role: "user", content: ask.query, timestamp: Date.now() }] },
				{
					signal: ask.signal,
					sessionId: session,
					cacheRetention: "none",
					transport: "sse",
					timeoutMs: SILENCE_MS,
					maxRetries: 0,
					onPayload: (built: unknown, sent: Model<Api>) =>
						kept(() => {
							label = LABELS[providerKindOf(sent)];
							chosen = chosenFor(sent, ask);
							return chosen.payload(built);
						}),
					onProviderStreamEvent: (event: Raw) => kept(() => chosen?.event(event)),
					fetch: watched,
				},
			)
			.result();
		ask.signal.throwIfAborted();
		if (failure !== undefined) {
			if (failure.error instanceof UnsupportedModel) throw failure.error;
			throw failed(textOf(failure.error), secrets);
		}
		if (chosen === undefined || message.stopReason === "error" || message.stopReason === "aborted") {
			const why = (await refused?.()) ?? message.errorMessage;
			ask.signal.throwIfAborted();
			throw failed(why ?? "The provider ended the search without an answer.", secrets);
		}
		const said = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n");
		const result = await chosen.result(said);
		ask.signal.throwIfAborted();
		const incomplete =
			message.stopReason === "length" ? "length" : message.rawStopReason === "pause_turn" ? "pause_turn" : undefined;
		if (result.text.trim() === "")
			throw new NoAnswer(
				incomplete === "length"
					? "The search reached the model's output limit before it gave any answer."
					: "The provider ended the search without an answer.",
				message.usage,
			);
		return { result: { ...result, incomplete }, usage: message.usage };
	} finally {
		over.abort();
	}
}

/** The error of a search that failed because of `why`: no key in it, and only then cut to its bound. */
function failed(why: string, secrets: Secrets): Error {
	return new Error(secrets.redact(why).slice(0, ERROR_CHARS));
}

/** `text` once it is in; `undefined` when it fails, takes longer than `ms`, or `signal` is aborted first. */
async function within(text: Promise<string>, ms: number, signal: AbortSignal): Promise<string | undefined> {
	const end = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
	return Promise.race([
		text.catch(() => undefined),
		new Promise<undefined>((resolve) => {
			if (end.aborted) resolve(undefined);
			else end.addEventListener("abort", () => resolve(undefined), { once: true });
		}),
	]);
}

/** An error's text, with its cause's (a transport's own error says only "fetch failed"). */
function textOf(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}
