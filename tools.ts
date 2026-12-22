// The two tools, as the model gets them. Names, parameters, descriptions and answers are pi-web-search 1.7.0's (MIT,
// ttttmr, https://github.com/ttttmr/pi-web-search), src/index.ts, web_search.ts, url_context.ts. See NOTICE.md.

import {
	type Api,
	arr,
	type Context,
	described,
	type JsonObject,
	type Model,
	obj,
	opt,
	str,
} from "@earendil-works/pi-roam/v1";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-roam/v1/worker";
import { type DirectTool, defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { URL_CONTEXT, WEB_SEARCH } from "./contract.ts";
import type { Ask } from "./native/adapter.ts";
import { type Formatted, formatUrlContextResult, formatWebSearchResult } from "./native/format.ts";
import { SUPPORTED, supportsUrlContext } from "./native/kinds.ts";
import { NoAnswer, searchWith, UnsupportedModel } from "./request.ts";

const MAX_URLS = 20;

// Neither tool is `replay: "safe"`: each search is paid for, so one a restart interrupted is reported as interrupted and
// the agent decides whether to search again.

/** The answer's bound, its start kept: 50 KB and 2000 lines. */
const OUTPUT_LIMITS = { maxBytes: 50 * 1024, maxLines: 2000, retain: "head" } as const;

/** `web_search`: a search with the current model's provider, for session `session`. */
export function webSearchTool(session: string): DirectTool {
	return defineTool({
		name: WEB_SEARCH,
		direct: true,
		description:
			"Search the web using the current supported provider (Google Gemini, xAI Grok, OpenAI, Anthropic, or " +
			"OpenCode Zen/Go). Optionally include URLs to analyze alongside search results.",
		parameters: obj({
			query: described(str(), "The search query or question to answer"),
			urls: opt(described(arr(str(), { max: MAX_URLS }), "Additional URLs to analyze along with search (up to 20)")),
		}),
		outputLimits: OUTPUT_LIMITS,
		execute: ({ query, urls = [] }, api, context) => {
			api.output(
				urls.length > 0 ? `Searching and analyzing ${urls.length} URL(s)...\n` : `Searching for "${query}"...\n`,
			);
			return run(session, api, context, { tool: "web_search", query, urls }, formatWebSearchResult);
		},
	}) as DirectTool;
}

/** `url_context`: a look at addresses with the current model's provider. */
export function urlContextTool(session: string): DirectTool {
	return defineTool({
		name: URL_CONTEXT,
		direct: true,
		description:
			"Analyze the content of up to 20 public URLs using provider-native URL retrieval (Gemini URL " +
			"Context). Supports web pages, documents, images and YouTube videos.",
		parameters: obj({
			query: described(str(), "Question or task to perform on the URLs"),
			urls: described(
				arr(str(), { min: 1, max: MAX_URLS }),
				"Public URLs to analyze (web pages, documents, images, YouTube videos, etc).",
			),
		}),
		outputLimits: OUTPUT_LIMITS,
		execute: ({ query, urls }, api, context) => {
			api.output(`Analyzing ${urls.length} URL${urls.length > 1 ? "s" : ""}...\n`);
			return run(session, api, context, { tool: "url_context", query, urls }, formatUrlContextResult);
		},
	}) as DirectTool;
}

/** Asks the calling conversation's model now, and answers as `format` writes it; every failure is an error result. */
async function run(
	session: string,
	api: ToolExecutionApi,
	context: Context,
	asked: Pick<Ask, "tool" | "query" | "urls">,
	format: (result: Parameters<typeof formatWebSearchResult>[0], options: { modelId: string }) => Formatted,
): Promise<ToolExecutionResult> {
	const signal = context.abortSignal ?? new AbortController().signal;
	const { model: chosen, thinkingLevel } = await api.agent(context);
	if (chosen === undefined)
		return failed(
			`Failed: No current model selected for web search. Select a model that speaks one of: ${SUPPORTED}.`,
			{ error: "missing_config" },
		);
	const model = api.models.getModel(chosen.provider, chosen.modelId);
	if (model === undefined)
		return failed(`Failed: The current model ${chosen.modelId} is not available from its model provider now.`, {
			error: "model_not_available",
			currentModel: chosen.modelId,
		});
	if (asked.tool === "url_context" && !supportsUrlContext(model)) return noUrlContext(api, model);
	try {
		const ask: Ask = { ...asked, thinkingLevel, signal, progress: (text) => api.output(text) };
		const { result, usage } = await searchWith(api.models, model, ask, session);
		const { text, details } = format(result, { modelId: model.id });
		return {
			output: [{ type: "text", text }],
			details: json(details),
			usage,
		};
	} catch (error) {
		// Stopped: the harness answers the call.
		signal.throwIfAborted();
		if (error instanceof UnsupportedModel) return unsupported(api, model);
		const result = failed(`Error: ${error instanceof Error ? error.message : String(error)}`, { error: true });
		return error instanceof NoAnswer ? { ...result, usage: error.usage } : result;
	}
}

/** The model as an error names it: its id, its provider's name and its protocol. */
function describe(api: ToolExecutionApi, model: Model<Api>): string {
	return `${model.id} (${api.models.getProvider(model.provider)?.name ?? model.provider}/${model.api})`;
}

function unsupported(api: ToolExecutionApi, model: Model<Api>): ToolExecutionResult {
	const current = describe(api, model);
	return failed(
		`Failed: The current model ${current} does not support native web search. web_search will not switch to another ` +
			"configured model automatically to avoid unexpected API costs. Ask the user to select a model that speaks one " +
			`of: ${SUPPORTED}.`,
		{ error: "unsupported_model", currentModel: current },
	);
}

function noUrlContext(api: ToolExecutionApi, model: Model<Api>): ToolExecutionResult {
	return failed(
		`url_context currently requires a Google Gemini-compatible model. Current model: ${describe(api, model)}.\n\n` +
			"Use web_search for cross-provider web search, or switch to Gemini for provider-native URL context retrieval.",
		{ error: "unsupported_provider", model: model.id, grounded: false },
	);
}

function failed(text: string, details: JsonObject): ToolExecutionResult {
	return { isError: true, output: [{ type: "text", text }], details };
}

/** `value` as JSON: fields without a value left out. */
function json(value: object): JsonObject {
	return JSON.parse(JSON.stringify(value)) as JsonObject;
}
