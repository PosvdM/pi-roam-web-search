// What each provider's file gives `request.ts`.

import type { Api, Model } from "@earendil-works/pi-roam/v1";
import type { ModelThinkingLevel } from "@earendil-works/pi-roam/v1/worker";
import type { Raw, StreamResult } from "./types.ts";

/** One tool call, as the providers' files read it. */
export interface Ask {
	readonly tool: "web_search" | "url_context";
	readonly query: string;
	readonly urls: readonly string[];
	/** The calling conversation's thinking level. */
	readonly thinkingLevel: ModelThinkingLevel;
	readonly signal: AbortSignal;
	/** Running output, for people watching the call. */
	readonly progress: (text: string) => void;
}

/** A search made as a model request in the model's own protocol: pi-ai sends it and hands over each stream event. */
export interface Adapter {
	/** The body to send, made from the one pi-ai built. */
	payload(built: Raw): Raw;
	event(event: Raw): void;
	result(): StreamResult | Promise<StreamResult>;
}

export type SentModel = Model<Api>;

/** The prompt of a search. */
export function searchPrompt({ query, urls }: Pick<Ask, "query" | "urls">): string {
	return urls.length === 0 ? query : `${query}\n\nAlso analyze these URLs:\n${urls.join("\n")}`;
}

/** An answer that isn't a success, as the error the tool shows. */
export async function httpError(label: string, response: Response): Promise<Error> {
	const text = (await response.text().catch(() => "")).slice(0, 8000);
	return new Error(`${label} API error (${response.status}): ${text || response.statusText}`);
}
