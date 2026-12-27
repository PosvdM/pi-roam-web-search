// What each provider's file gives `request.ts`.

import type { Api, Model } from "@earendil-works/pi-roam/v1";
import type { ModelThinkingLevel } from "@earendil-works/pi-roam/v1/worker";
import type { Raw, StreamResult } from "./types.ts";

/** One tool call, as the providers' files read it. */
export interface Ask {
	readonly tool: "web_search" | "url_context";
	readonly query: string;
	readonly resultsOnly?: boolean;
	readonly urls: readonly string[];
	/** The calling conversation's thinking level. */
	readonly thinkingLevel: ModelThinkingLevel;
	/** pi-ai's own, from the host: `level`, or the nearest `model` has. */
	readonly clampThinkingLevel: (model: Model<Api>, level: ModelThinkingLevel) => ModelThinkingLevel;
	readonly signal: AbortSignal;
	/** Running output, for people watching the call. */
	readonly progress: (text: string) => void;
}

/** A search made as a model request in the model's own protocol: pi-ai sends it and hands over each stream event. */
export interface Adapter {
	/** The body to send, made from the one pi-ai built. */
	payload(built: Raw): Raw;
	event(event: Raw): void;
	/** Given where an adapter needs what the events leave out: the answer's body as sent (`undefined`: not read whole). */
	body?(text: Promise<string | undefined>): void;
	/** The answer; `said` is the text of pi-ai's own message, for request code that hands over no events. */
	result(said: string): StreamResult | Promise<StreamResult>;
}

export type SentModel = Model<Api>;

/** The prompt of a search. */
export function searchPrompt({ query, urls }: Pick<Ask, "query" | "urls">): string {
	return urls.length === 0 ? query : `${query}\n\nAlso analyze these URLs:\n${urls.join("\n")}`;
}
