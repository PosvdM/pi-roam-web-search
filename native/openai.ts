// Ported from pi-web-search 1.7.0 (MIT, ttttmr, https://github.com/ttttmr/pi-web-search), src/providers/openai.ts.
// See NOTICE.md.

import { clampThinkingLevel } from "@earendil-works/pi-roam/v1/worker";
import { type Adapter, type Ask, type SentModel, searchPrompt } from "./adapter.ts";
import { providerKindOf, searchDialectOf } from "./kinds.ts";
import {
	applyIndexCitations,
	deriveSources,
	mergeSearchResultMetadata,
	normalizeCitedSources,
	preserveInlineCitations,
	pushNativeSearchEvent,
	pushUniqueSearchResult,
	pushUniqueString,
	sanitizeSearchResults,
	titleFromUrl,
} from "./results.ts";
import type { NativeSearchCallDetail, Raw, SearchResultDetail, StreamResult } from "./types.ts";

function extractOpenAIUrlCitation(annotation: Raw): { endIndex?: number; title: string; url: string } | undefined {
	const nested = annotation?.url_citation || annotation?.urlCitation;
	const url = annotation?.url || nested?.url;
	if (!url || typeof url !== "string") return undefined;

	const title = annotation?.title || nested?.title || titleFromUrl(url);
	const endIndexValue = annotation?.end_index ?? annotation?.endIndex ?? nested?.end_index ?? nested?.endIndex;
	return {
		endIndex: typeof endIndexValue === "number" ? endIndexValue : undefined,
		title,
		url,
	};
}

/** A search in OpenAI's Responses protocol: OpenAI, Azure, Codex, Copilot, xAI and compatible gateways. */
export function openAISearch(model: SentModel, ask: Ask): Adapter {
	const isXai = providerKindOf(model) === "xai";
	// The dialect shapes the wire format only (input, include, citations); labels, providerKind and reasoning stay
	// keyed to the provider.
	const isGrok = searchDialectOf(model) === "grok";
	const isCodex = model.api === "openai-codex-responses";
	const searchProvider: "xai" | "openai" = isXai ? "xai" : "openai";
	const providerSourceName = searchProvider;
	const { progress } = ask;
	let accumulatedText = "";
	const citations: Array<{ endIndex?: number; title: string; url: string }> = [];
	const nativeSearchEvents: string[] = [];
	const nativeSearchCalls: NativeSearchCallDetail[] = [];
	const searchQueries: string[] = [];
	const searchResults: SearchResultDetail[] = [];

	// Where each text part starts in the whole text: a model may say a line before it searches, in a message of its own,
	// and a citation's index counts from its own part's start.
	const partStarts = new Map<string, number>();
	const partKey = (item: unknown, content: unknown) => `${item}:${content}`;

	const collectAnnotation = (annotation: Raw, part: string) => {
		if (annotation?.type !== "url_citation") return;
		const citation = extractOpenAIUrlCitation(annotation);
		if (!citation) return;
		const start = partStarts.get(part) ?? 0;
		citations.push({
			...citation,
			endIndex: citation.endIndex === undefined ? undefined : citation.endIndex + start,
		});
	};

	const collectWebSearchCall = (item: Raw) => {
		if (item?.type !== "web_search_call") return;
		const action = item.action || {};
		const call: NativeSearchCallDetail = {
			id: item.id,
			provider: searchProvider,
			status: item.status,
			actionType: action.type,
		};
		if (Array.isArray(action.queries)) {
			const queries = action.queries.filter((query: Raw): query is string => typeof query === "string");
			call.queries = queries;
			for (const query of queries) pushUniqueString(searchQueries, query);
		} else if (typeof action.query === "string") {
			call.queries = [action.query];
			pushUniqueString(searchQueries, action.query);
		}
		if (Array.isArray(action.sources)) {
			call.urls = action.sources
				.map((source: Raw) => source?.url)
				.filter((url: Raw): url is string => typeof url === "string");
			for (const source of action.sources) {
				if (!source?.url) continue;
				pushUniqueSearchResult(searchResults, {
					title: source.title || source.display_name || source.name || titleFromUrl(source.url),
					url: source.url,
					source: `${providerSourceName}.web_search_call.action.sources`,
					type: source.type || "url",
				});
			}
		}
		if (action.url) {
			call.urls = [...(call.urls || []), action.url];
			pushUniqueSearchResult(searchResults, {
				title: titleFromUrl(action.url),
				url: action.url,
				source: `${providerSourceName}.web_search_call.action.${action.type}`,
				type: action.type,
			});
		}
		const existingCall = call.id ? nativeSearchCalls.find((existing) => existing.id === call.id) : undefined;
		if (existingCall) {
			Object.assign(
				existingCall,
				Object.fromEntries(Object.entries(call).filter(([, value]) => value !== undefined)),
			);
		} else {
			nativeSearchCalls.push(call);
		}
	};

	const collectFromResponse = (response: Raw) => {
		for (const item of response?.output || []) {
			collectWebSearchCall(item);
			if (item?.type !== "message") continue;
			for (const [index, content] of (item.content || []).entries()) {
				if (content?.type !== "output_text") continue;
				for (const annotation of content.annotations || []) collectAnnotation(annotation, partKey(item.id, index));
			}
		}
	};

	return {
		payload: (built: Raw) => {
			const prompt = searchPrompt(ask);
			const body: Raw = {
				model: built.model,
				input:
					isGrok && !isCodex
						? [{ role: "user", content: prompt }]
						: [{ role: "user", content: [{ type: "input_text", text: prompt }] }],
				tools: [{ type: "web_search" }],
				include:
					isCodex || isGrok
						? ["web_search_call.action.sources"]
						: ["web_search_call.action.sources", "web_search_call.results"],
				stream: true,
				store: false,
			};
			// The conversation's level, clamped to the model's. Off or none leaves the choice to the provider: some
			// models reject `reasoning.effort: "none"`. xAI doesn't share OpenAI's effort semantics.
			if (!isXai && model.reasoning && ask.thinkingLevel !== "off") {
				const level = clampThinkingLevel(model, ask.thinkingLevel);
				if (level !== "off") body.reasoning = { effort: model.thinkingLevelMap?.[level] ?? level };
			}
			if (isCodex) {
				body.instructions = "Answer the user's request using web search when needed.";
				body.text = { verbosity: "low" };
				body.tool_choice = "required";
				body.parallel_tool_calls = true;
			}
			return body;
		},
		event: (event: Raw) => {
			if (event.type === "response.output_text.delta") {
				const part = partKey(event.item_id, event.content_index);
				const text = event.delta || "";
				if (!partStarts.has(part)) {
					if (accumulatedText) {
						accumulatedText += "\n\n";
						progress("\n\n");
					}
					partStarts.set(part, accumulatedText.length);
				}
				accumulatedText += text;
				progress(text);
			} else if (event.type === "response.output_text.annotation.added") {
				collectAnnotation(event.annotation, partKey(event.item_id, event.content_index));
			} else if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
				collectWebSearchCall(event.item);
			} else if (["response.completed", "response.done", "response.incomplete"].includes(event.type)) {
				collectFromResponse(event.response);
			} else if (
				event.type === "response.web_search_call.in_progress" ||
				event.type === "response.web_search_call.searching" ||
				event.type === "response.web_search_call.completed"
			) {
				if (nativeSearchEvents.length === 0) progress(`Searching the web with ${isXai ? "xAI" : "OpenAI"}...\n`);
				pushNativeSearchEvent(nativeSearchEvents, event.type);
				const call = nativeSearchCalls.find((item) => item.id === event.item_id);
				if (call) call.status = event.type.replace("response.web_search_call.", "");
				else
					nativeSearchCalls.push({
						id: event.item_id,
						provider: searchProvider,
						status: event.type.replace("response.web_search_call.", ""),
					});
			}
		},
		result: (): StreamResult => {
			const cited = isGrok
				? preserveInlineCitations(accumulatedText || "No answer available.", citations)
				: applyIndexCitations(accumulatedText || "No answer available.", citations);
			const citationDetails = citations.map((citation) => ({
				title: citation.title,
				url: citation.url,
				source: `${providerSourceName}.url_citation`,
				type: "citation",
			}));
			for (const citation of citationDetails) pushUniqueSearchResult(searchResults, citation);
			mergeSearchResultMetadata(searchResults, citationDetails);
			const sanitizedSearchResults = sanitizeSearchResults(searchResults);
			const sanitizedCitations = sanitizeSearchResults(citationDetails);
			mergeSearchResultMetadata(sanitizedSearchResults, sanitizedCitations);
			const derivedSources = deriveSources(sanitizedSearchResults, sanitizedCitations);

			return {
				text: cited.text,
				sources: cited.sources.length ? normalizeCitedSources(cited.sources) : derivedSources,
				providerKind: searchProvider,
				nativeSearchUsed:
					nativeSearchEvents.length > 0 || nativeSearchCalls.length > 0 || sanitizedSearchResults.length > 0,
				nativeSearchEvents,
				nativeSearchCalls,
				searchQueries,
				searchResults: sanitizedSearchResults,
				citations: sanitizedCitations,
			};
		},
	};
}
