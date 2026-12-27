// The tools in Pi Roam, as the model gets them. `pi/index.ts` gives the same tools in pi.

import {
	arr,
	bool,
	type Context,
	described,
	int,
	obj,
	oneOf,
	opt,
	str,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	clampThinkingLevel,
	RequestSettled,
	raiseAsAgents,
	type ToolExecutionApi,
	type ToolExecutionResult,
} from "@earendil-works/pi-roam/v1/worker";
import { type DirectTool, defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { type Answer, answer, failed, firstLine, noModel } from "./answer.ts";
import { ChromeRead } from "./contract.ts";
import { browserUrl, fetchPages } from "./fetch/read.ts";
import {
	FETCH_CHARS,
	FETCH_MODES,
	FETCH_PAGES,
	KEYWORD_CHARS,
	MAX_URLS,
	URL_CONTEXT,
	URL_CONTEXT_TEXT,
	WEB_FETCH,
	WEB_FETCH_TEXT,
	WEB_SEARCH,
	WEB_SEARCH_TEXT,
} from "./names.ts";
import type { Ask } from "./native/adapter.ts";

// No tool is `replay: "safe"`: each search is paid for, so one a restart interrupted is reported as interrupted and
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
			resultsOnly: opt(described(bool(), WEB_SEARCH_TEXT.resultsOnly)),
			urls: opt(described(arr(str(), { max: MAX_URLS }), WEB_SEARCH_TEXT.urls)),
		}),
		outputLimits: OUTPUT_LIMITS,
		execute: ({ query, urls = [], resultsOnly }, api, context) =>
			run(session, api, context, { tool: "web_search", query, urls, resultsOnly }),
	}) as DirectTool;
}

export function webFetchTool(): DirectTool {
	return defineTool({
		name: WEB_FETCH,
		direct: true,
		description: WEB_FETCH_TEXT.description,
		parameters: obj({
			mode: opt(described(oneOf(...FETCH_MODES), WEB_FETCH_TEXT.mode)),
			urls: described(arr(str(), { min: 1, max: FETCH_PAGES }), WEB_FETCH_TEXT.urls),
			offset: opt(described(int({ min: 1 }), WEB_FETCH_TEXT.offset)),
			limit: opt(described(int({ min: 1, max: FETCH_CHARS }), WEB_FETCH_TEXT.limit)),
			keyword: opt(described(str({ min: 1, max: KEYWORD_CHARS }), WEB_FETCH_TEXT.keyword)),
		}),
		outputLimits: OUTPUT_LIMITS,
		execute: async (args, api, context) => {
			const url = browserUrl(args);
			if (args.mode === "chrome" && url) {
				// 授权只属于本次调用和这个完整地址。等待和拒绝时不接触浏览器，Agent 不能用参数代答。
				const memo = "posvdm.web-search.chrome-read";
				const refused = () => given(failed("Reading this Chrome tab was not approved.", { error: "not_approved" }));
				const asked = await api.memo<{ request: string; url: string }>(memo, context);
				if (asked && asked.url !== url) return refused();
				const settled = asked && (await api.readSignal(RequestSettled, asked.request, context));
				if (!settled) {
					const receipt = await raiseAsAgents(
						ChromeRead,
						{
							input: { url },
							why: "将读取该标签页中可能含登录信息的正文。正文片段会发给当前对话的模型，浏览器工具的结果可能保留在本机。",
						},
						context,
					);
					if (receipt.status !== "open" && receipt.status !== "resolved") return refused();
					if (!asked) await api.memo(memo, { request: receipt.request, url }, context);
					return { kind: "sleep", signals: [RequestSettled.key(receipt.request)] };
				}
				if (settled.kind !== "value" || settled.value.status !== "resolved") return refused();
				const result = settled.value.result;
				if (!result || typeof result !== "object" || !("allow" in result) || result.allow !== true)
					return refused();
			}
			return given(
				await fetchPages(args, context.abortSignal ?? new AbortController().signal, async (name, input, signal) => {
					const nested = await api.executeTool(name, input, withAbortSignal(signal, context), {
						key: name,
						namespace: name.slice(0, name.lastIndexOf("__")),
						progress: false,
					});
					return nested.isError ? undefined : nested.structuredOutput;
				}),
			);
		},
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
	asked: Pick<Ask, "tool" | "query" | "urls" | "resultsOnly">,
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
				thinkingLevel,
				clampThinkingLevel,
				signal: context.abortSignal ?? new AbortController().signal,
				progress: (text) => api.output(text),
			},
		),
	);
}

function given({ text, ...rest }: Answer): ToolExecutionResult {
	return { ...rest, output: [{ type: "text", text }] };
}
