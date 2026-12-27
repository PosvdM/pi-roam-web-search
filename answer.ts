// A tool call's answer, the same in Pi Roam and in pi: `tools.ts` and `pi/index.ts` say who asks and hand the answer
// over in their host's form. Only types come from a host here, so that either loads this without the other.

import type { Api, JsonObject, Model } from "@earendil-works/pi-roam/v1";
import type { Usage } from "@earendil-works/pi-roam/v1/worker";
import type { Ask } from "./native/adapter.ts";
import { formatUrlContextResult, formatWebSearchResult } from "./native/format.ts";
import { SUPPORTED, supportsUrlContext } from "./native/kinds.ts";
import { resultList } from "./native/list.ts";
import { NoAnswer, type SearchModels, searchWith, UnsupportedModel } from "./request.ts";

/** Who asks: the conversation's model, and the host's way to reach it. */
export interface Caller {
	readonly models: SearchModels;
	readonly model: Model<Api>;
	/** The name of the model's provider, for errors. */
	readonly provider: string;
	/** The session's id. */
	readonly session: string;
}

export interface Answer {
	readonly isError?: true;
	readonly text: string;
	readonly details: JsonObject;
	readonly usage?: Usage;
}

/** What a call says while nothing has come back yet. */
export function firstLine({ tool, query, urls }: Pick<Ask, "tool" | "query" | "urls">): string {
	if (tool === "url_context") return `Analyzing ${urls.length} URL${urls.length > 1 ? "s" : ""}...\n`;
	return urls.length > 0 ? `Searching and analyzing ${urls.length} URL(s)...\n` : `Searching for "${query}"...\n`;
}

/** Asks the caller's model; every failure is an error answer, except a stop, which rejects with the signal's reason. */
export async function answer({ models, model, provider, session }: Caller, ask: Ask): Promise<Answer> {
	const current = `${model.id} (${provider}/${model.api})`;
	if (ask.tool === "url_context" && !supportsUrlContext(model))
		return failed(
			`url_context currently requires a Google Gemini-compatible model. Current model: ${current}.\n\n` +
				"Use web_search for cross-provider web search, or switch to Gemini for provider-native URL context retrieval.",
			{ error: "unsupported_provider", model: model.id, grounded: false },
		);
	try {
		const { result, usage } = await searchWith(
			models,
			model,
			ask.resultsOnly ? { ...ask, progress: () => {} } : ask,
			session,
		);
		if (ask.resultsOnly) return { ...resultList(result, model.id), usage };
		const format = ask.tool === "url_context" ? formatUrlContextResult : formatWebSearchResult;
		const { text, details } = format(result, { modelId: model.id });
		return { text, details: json(details), usage };
	} catch (error) {
		// Stopped: the host answers the call.
		ask.signal.throwIfAborted();
		if (error instanceof UnsupportedModel)
			return failed(
				`Failed: The current model ${current} does not support native web search. web_search will not switch to ` +
					"another configured model automatically to avoid unexpected API costs. Ask the user to select a model " +
					`that speaks one of: ${SUPPORTED}.`,
				{ error: "unsupported_model", currentModel: current },
			);
		const answered = failed(`Error: ${error instanceof Error ? error.message : String(error)}`, { error: true });
		return error instanceof NoAnswer ? { ...answered, usage: error.usage } : answered;
	}
}

/** The answer where the conversation has no model. */
export function noModel(): Answer {
	return failed(`Failed: No current model selected for web search. Select a model that speaks one of: ${SUPPORTED}.`, {
		error: "missing_config",
	});
}

export function failed(text: string, details: JsonObject): Answer {
	return { isError: true, text, details };
}

/** `value` as JSON: fields without a value left out. */
function json(value: object): JsonObject {
	return JSON.parse(JSON.stringify(value)) as JsonObject;
}
