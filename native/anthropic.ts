// Ported from pi-web-search 1.7.0 (MIT, ttttmr, https://github.com/ttttmr/pi-web-search), src/providers/anthropic.ts.
// See NOTICE.md.

import { type Adapter, type Ask, type SentModel, searchPrompt } from "./adapter.ts";
import {
	applyTextCitations,
	mergeSearchResultMetadata,
	pushNativeSearchEvent,
	pushUniqueSearchResult,
	sanitizeSearchResults,
	sourcesOf,
	titleFromUrl,
} from "./results.ts";
import type { NativeSearchCallDetail, Raw, SearchResultDetail, StreamResult } from "./types.ts";

/** The body of a search: one question, Anthropic's search tool, no conversation. */
function searchBody(model: SentModel, prompt: string) {
	return {
		model: model.id,
		max_tokens: Math.min(Math.max(1024, Math.floor(model.maxTokens / 3) || 4096), 8192),
		messages: [{ role: "user", content: prompt }],
		tools: [
			{
				type: "web_search_20260209",
				name: "web_search",
				max_uses: 10,
				// Keep direct search compatible with models without programmatic tool calling.
				allowed_callers: ["direct"],
			},
		],
		stream: true,
	};
}

/** A search in Anthropic's Messages protocol. */
export function anthropicSearch(model: SentModel, ask: Ask): Adapter {
	const kind = "anthropic";
	const { progress } = ask;
	let accumulatedText = "";
	const citations: Array<{ citedText?: string; title: string; url: string }> = [];
	const nativeSearchEvents: string[] = [];
	const nativeSearchCalls: NativeSearchCallDetail[] = [];
	const searchResults: SearchResultDetail[] = [];
	// The searches whose input is still coming, by their block's index: it comes as pieces of JSON after an empty one.
	const inputs = new Map<number, { readonly call: NativeSearchCallDetail; json: string }>();

	const readQuery = (index: number) => {
		const input = inputs.get(index);
		inputs.delete(index);
		if (input === undefined || input.json === "") return;
		try {
			const { query } = JSON.parse(input.json);
			if (typeof query === "string") input.call.queries = [query];
		} catch {
			// Cut off: the query is only a detail.
		}
	};

	const collectSource = (source: Raw) => {
		if (!source?.url) return;
		const title = source.title || titleFromUrl(source.url);
		citations.push({ title, url: source.url });
		pushUniqueSearchResult(searchResults, {
			title,
			url: source.url,
			pageAge: source.page_age ?? source.pageAge,
			...(ask.resultsOnly ? { snippet: source.snippet || source.description } : {}),
			source: `${kind}.web_search_tool_result`,
			type: source.type || "web_search_result",
		});
	};

	return {
		payload: (built: Raw) => ({
			...searchBody(model, searchPrompt(ask)),
			model: built.model,
			// pi-ai's own: the Claude Code prompt a subscription login must send, the betas, the configured fallbacks.
			...(built.system === undefined ? {} : { system: built.system }),
			...(built.betas === undefined ? {} : { betas: built.betas }),
			...(built.fallbacks === undefined ? {} : { fallbacks: built.fallbacks }),
		}),
		event: (event: Raw) => {
			if (event.type === "content_block_start") {
				const block = event.content_block;
				if (block?.type === "text" && block.text) {
					accumulatedText += block.text;
					progress(block.text);
				} else if (block?.type === "server_tool_use" && block.name === "web_search") {
					if (nativeSearchCalls.length === 0) progress("Searching the web with Anthropic...\n");
					pushNativeSearchEvent(nativeSearchEvents, `${kind}.content_block_start.server_tool_use.web_search`);
					const call: NativeSearchCallDetail = {
						id: block.id,
						provider: kind,
						status: "in_progress",
						actionType: block.name,
						queries: typeof block.input?.query === "string" ? [block.input.query] : undefined,
					};
					nativeSearchCalls.push(call);
					inputs.set(event.index, { call, json: "" });
				} else if (block?.type === "web_search_tool_result") {
					pushNativeSearchEvent(nativeSearchEvents, `${kind}.content_block_start.web_search_tool_result`);
					const call = nativeSearchCalls.find((item) => item.id === block.tool_use_id);
					if (call) call.status = "completed";
					else
						nativeSearchCalls.push({
							id: block.tool_use_id,
							provider: kind,
							status: "completed",
							actionType: "web_search",
						});
					if (Array.isArray(block.content)) {
						for (const result of block.content) collectSource(result);
					} else if (block.content?.type === "web_search_tool_result_error") {
						pushUniqueSearchResult(searchResults, {
							status: block.content.error_code,
							source: `${kind}.web_search_tool_result_error`,
							type: block.content.type,
						});
					}
				}
			} else if (event.type === "content_block_delta") {
				const delta = event.delta;
				if (delta?.type === "text_delta") {
					accumulatedText += delta.text || "";
					progress(delta.text || "");
				} else if (delta?.type === "input_json_delta") {
					const input = inputs.get(event.index);
					if (input !== undefined) input.json += delta.partial_json || "";
				} else if (delta?.type === "citations_delta") {
					const citation = delta.citation;
					if (citation?.type === "web_search_result_location" && citation.url) {
						const detail = {
							citedText: citation.cited_text,
							title: citation.title || titleFromUrl(citation.url),
							url: citation.url,
							source: `${kind}.citations_delta`,
							type: citation.type,
						};
						citations.push({ citedText: detail.citedText, title: detail.title, url: detail.url });
						pushUniqueSearchResult(searchResults, detail);
					}
				}
			} else if (event.type === "content_block_stop") readQuery(event.index);
		},
		result: (said: string): StreamResult => {
			const cited = applyTextCitations(accumulatedText.trim() === "" ? said : accumulatedText, citations);
			const citationDetails = citations.map((citation) => ({
				title: citation.title || titleFromUrl(citation.url),
				url: citation.url,
				citedText: citation.citedText,
				source: `${kind}.citation`,
				type: "citation",
			}));
			mergeSearchResultMetadata(searchResults, citationDetails);
			const sanitizedSearchResults = sanitizeSearchResults(searchResults);
			const sanitizedCitations = sanitizeSearchResults(citationDetails);
			mergeSearchResultMetadata(sanitizedSearchResults, sanitizedCitations);

			return {
				text: cited.text,
				sources: cited.sources.length ? cited.sources : sourcesOf(sanitizedSearchResults),
				providerKind: kind,
				nativeSearchUsed:
					nativeSearchEvents.length > 0 || nativeSearchCalls.length > 0 || sanitizedSearchResults.length > 0,
				nativeSearchEvents,
				nativeSearchCalls,
				searchQueries: nativeSearchCalls.flatMap((call) => call.queries || []),
				searchResults: ask.resultsOnly ? searchResults : sanitizedSearchResults,
				citations: sanitizedCitations,
			};
		},
	};
}
