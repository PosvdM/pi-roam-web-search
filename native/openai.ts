// Ported from pi-web-search 1.7.0 (MIT, ttttmr, https://github.com/ttttmr/pi-web-search), src/providers/openai.ts.
// See NOTICE.md.

import { type Adapter, type Ask, type SentModel, searchPrompt } from "./adapter.ts";
import { providerKindOf, searchDialectOf } from "./kinds.ts";
import {
	applyIndexCitations,
	mergeSearchResultMetadata,
	numberInlineCitations,
	pushNativeSearchEvent,
	pushUniqueSearchResult,
	pushUniqueString,
	sanitizeSearchResults,
	sourcesOf,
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

/** One text of the answer: a model may say a line before it searches, in a message of its own. */
type Part = { text: string; readonly citations: Array<{ endIndex?: number; title: string; url: string }> };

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
	const nativeSearchEvents: string[] = [];
	const nativeSearchCalls: NativeSearchCallDetail[] = [];
	const searchQueries: string[] = [];
	const searchResults: SearchResultDetail[] = [];
	const providerHits: SearchResultDetail[] = [];

	// The answer's parts in their order, each with its own citations: a citation's index counts from its part's start.
	// A part is known by its place in the output. Some services (GitHub Copilot) give each event another `item_id`, so
	// the id only stands in for a place that isn't given.
	const parts = new Map<string, Part>();
	const partKey = (place: unknown, content: unknown) => `${place}:${content}`;
	const partOf = (key: string): Part => {
		let part = parts.get(key);
		if (part === undefined) {
			part = { text: "", citations: [] };
			parts.set(key, part);
		}
		return part;
	};
	const partOfEvent = (event: Raw) => partOf(partKey(event.output_index ?? event.item_id, event.content_index));

	const say = (event: Raw) => {
		if (!event.delta) return;
		const part = partOfEvent(event);
		if (part.text === "" && [...parts.values()].some(({ text }) => text !== "")) progress("\n\n");
		part.text += event.delta;
		progress(event.delta);
	};

	const collectAnnotation = (annotation: Raw, part: Part) => {
		if (annotation?.type !== "url_citation") return;
		const citation = extractOpenAIUrlCitation(annotation);
		if (!citation) return;
		// xAI gives a citation's number as its title.
		if (isGrok && /^\d+$/.test(citation.title)) citation.title = titleFromUrl(citation.url);
		part.citations.push(citation);
	};

	/** A finished message at `place`: its citations, and its text where the stream gave none. */
	const collectMessage = (item: Raw, place: unknown) => {
		if (item?.type !== "message") return;
		for (const [index, content] of (item.content || []).entries()) {
			const text = content?.type === "refusal" ? content.refusal : content?.text;
			if (typeof text !== "string" || text === "") continue;
			// The same text is the same part, also where the final output counts its items otherwise than the stream.
			const here = parts.get(partKey(place, index));
			const part =
				here?.text === text
					? here
					: ([...parts.values()].find((other) => other.text === text) ??
						here ??
						parts.get(partKey(item.id, index)) ??
						partOf(partKey(place, index)));
			if (part.text === "") part.text = text;
			for (const annotation of content.annotations || []) collectAnnotation(annotation, part);
		}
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
		if (ask.resultsOnly) {
			for (const group of [item.results, action.sources]) {
				if (!Array.isArray(group)) continue;
				for (const row of group) {
					if (typeof row?.url !== "string") continue;
					providerHits.push({
						url: row.url,
						title: row.title || row.display_name || row.name,
						snippet: row.snippet || row.description || row.text,
					});
				}
			}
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
		for (const [place, item] of (response?.output || []).entries()) {
			collectWebSearchCall(item);
			collectMessage(item, place);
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
			// Off or none leaves the choice to the provider: some models reject `reasoning.effort: "none"`, and off isn't
			// clamped, as a model without it would get its lowest level. xAI doesn't share OpenAI's effort semantics.
			if (!isXai && model.reasoning && ask.thinkingLevel !== "off") {
				const level = ask.clampThinkingLevel(model, ask.thinkingLevel);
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
			if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
				say(event);
			} else if (event.type === "response.output_text.annotation.added") {
				collectAnnotation(event.annotation, partOfEvent(event));
			} else if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
				collectWebSearchCall(event.item);
				if (event.type === "response.output_item.done")
					collectMessage(event.item, event.output_index ?? event.item?.id);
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
		result: (said: string): StreamResult => {
			let text = "";
			const citations: Part["citations"] = [];
			for (const part of parts.values()) {
				if (part.text.trim() === "") continue;
				if (text !== "") text += "\n\n";
				const start = text.length;
				text += part.text;
				for (const { endIndex, ...citation } of part.citations)
					citations.push({
						...citation,
						endIndex: endIndex === undefined ? undefined : start + Math.min(endIndex, part.text.length),
					});
			}
			if (text === "") text = said;
			const cited = isGrok ? numberInlineCitations(text, citations) : applyIndexCitations(text, citations);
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

			return {
				text: cited.text,
				sources: cited.sources.length ? cited.sources : sourcesOf(sanitizedSearchResults),
				providerKind: searchProvider,
				nativeSearchUsed:
					nativeSearchEvents.length > 0 || nativeSearchCalls.length > 0 || sanitizedSearchResults.length > 0,
				nativeSearchEvents,
				nativeSearchCalls,
				searchQueries,
				searchResults: ask.resultsOnly ? [...providerHits, ...citationDetails] : sanitizedSearchResults,
				citations: sanitizedCitations,
			};
		},
	};
}
