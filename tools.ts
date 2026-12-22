// The two tools in Pi Roam, as the model gets them. `pi/index.ts` gives the same two in pi.

import { arr, type Context, described, obj, opt, str } from "@earendil-works/pi-roam/v1";
import { clampThinkingLevel, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-roam/v1/worker";
import { type DirectTool, defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { type Answer, answer, failed, firstLine, noModel } from "./answer.ts";
import { MAX_URLS, URL_CONTEXT, URL_CONTEXT_TEXT, WEB_SEARCH, WEB_SEARCH_TEXT } from "./names.ts";
import type { Ask } from "./native/adapter.ts";

// Neither tool is `replay: "safe"`: each search is paid for, so one a restart interrupted is reported as interrupted and
// the agent decides whether to search again.

/** The answer's bound, its start kept: 50 KB and 2000 lines. */
const OUTPUT_LIMITS = { maxBytes: 50 * 1024, maxLines: 2000, retain: "head" } as const;

/** `web_search`: a search with the current model's provider, for session `session`. */
export function webSearchTool(session: string): DirectTool {
	return defineTool({
		name: WEB_SEARCH,
		direct: true,
		description: WEB_SEARCH_TEXT.description,
		parameters: obj({
			query: described(str(), WEB_SEARCH_TEXT.query),
			urls: opt(described(arr(str(), { max: MAX_URLS }), WEB_SEARCH_TEXT.urls)),
		}),
		outputLimits: OUTPUT_LIMITS,
		execute: ({ query, urls = [] }, api, context) => run(session, api, context, { tool: "web_search", query, urls }),
	}) as DirectTool;
}

/** `url_context`: a look at addresses with the current model's provider. */
export function urlContextTool(session: string): DirectTool {
	return defineTool({
		name: URL_CONTEXT,
		direct: true,
		description: URL_CONTEXT_TEXT.description,
		parameters: obj({
			query: described(str(), URL_CONTEXT_TEXT.query),
			urls: described(arr(str(), { min: 1, max: MAX_URLS }), URL_CONTEXT_TEXT.urls),
		}),
		outputLimits: OUTPUT_LIMITS,
		execute: ({ query, urls }, api, context) => run(session, api, context, { tool: "url_context", query, urls }),
	}) as DirectTool;
}

/** Asks the calling conversation's model now. */
async function run(
	session: string,
	api: ToolExecutionApi,
	context: Context,
	asked: Pick<Ask, "tool" | "query" | "urls">,
): Promise<ToolExecutionResult> {
	api.output(firstLine(asked));
	const { model: chosen, thinkingLevel } = await api.agent(context);
	if (chosen === undefined) return given(noModel());
	const model = api.models.getModel(chosen.provider, chosen.modelId);
	if (model === undefined)
		return given(
			failed(`Failed: The current model ${chosen.modelId} is not available from its model provider now.`, {
				error: "model_not_available",
				currentModel: chosen.modelId,
			}),
		);
	const provider = api.models.getProvider(model.provider)?.name ?? model.provider;
	return given(
		await answer(
			{ models: api.models, model, provider, session },
			{
				...asked,
				thinkingLevelOn: (sent) => clampThinkingLevel(sent, thinkingLevel),
				signal: context.abortSignal ?? new AbortController().signal,
				progress: (text) => api.output(text),
			},
		),
	);
}

function given({ text, ...rest }: Answer): ToolExecutionResult {
	return { ...rest, output: [{ type: "text", text }] };
}
