// Ported from pi-web-search 1.7.0 (MIT, ttttmr, https://github.com/ttttmr/pi-web-search), src/providers/google.ts.
// See NOTICE.md.

import { type Adapter, type Ask, searchPrompt } from "./adapter.ts";
import { deriveSources, pushUniqueSearchResult, sanitizeSearchResults, titleFromUrl } from "./results.ts";
import type { Raw, SearchResultDetail, Source, StreamResult } from "./types.ts";

function isGoogleGroundingRedirect(url: string | undefined): boolean {
	return !!url && /^https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\//.test(url);
}

/** How long all redirects together may take: past it, the addresses stay as Google gave them. */
const REDIRECTS_MS = 10_000;

async function resolveGoogleGroundingRedirectUrls(
	searchResults: SearchResultDetail[],
	citations: SearchResultDetail[],
	signal: AbortSignal,
) {
	const redirectUrls = [
		...new Set(
			[...searchResults, ...citations]
				.map((item) => item.url)
				.filter((url): url is string => isGoogleGroundingRedirect(url)),
		),
	];
	if (redirectUrls.length === 0) return;

	const resolved = new Map<string, string>();
	const within = AbortSignal.any([signal, AbortSignal.timeout(REDIRECTS_MS)]);
	await Promise.all(
		redirectUrls.slice(0, 20).map(async (url) => {
			try {
				const response = await fetch(url, { method: "HEAD", redirect: "manual", signal: within });
				const location = response.headers.get("location");
				if (location) resolved.set(url, location);
			} catch {
				// Ignore redirect resolution failures and keep the original URL.
			}
		}),
	);

	if (resolved.size === 0) return;
	for (const item of [...searchResults, ...citations]) {
		if (!item.url) continue;
		const canonicalUrl = resolved.get(item.url);
		if (!canonicalUrl) continue;
		item.url = canonicalUrl;
		if (!item.title || item.title === "Unknown") item.title = titleFromUrl(canonicalUrl);
	}
}

function extractGoogleSearchDetails(groundingMetadata: Raw): {
	searchQueries: string[];
	searchResults: SearchResultDetail[];
	citations: SearchResultDetail[];
} {
	const searchQueries = groundingMetadata?.webSearchQueries || [];
	const chunks = groundingMetadata?.groundingChunks || [];
	const supports = groundingMetadata?.groundingSupports || [];
	const searchResults: SearchResultDetail[] = [];
	const citations: SearchResultDetail[] = [];

	chunks.forEach((chunk: Raw) => {
		if (!chunk?.web) return;
		pushUniqueSearchResult(searchResults, {
			title: chunk.web.title || "Unknown",
			url: chunk.web.uri || "",
			source: "google.groundingChunks",
			type: "web",
		});
	});

	supports.forEach((support: Raw) => {
		for (const index of support?.groundingChunkIndices || []) {
			const web = chunks[index]?.web;
			if (!web) continue;
			pushUniqueSearchResult(citations, {
				title: web.title || "Unknown",
				url: web.uri || "",
				citedText: support?.segment?.text,
				source: "google.groundingSupports",
				type: "citation",
			});
		}
	});

	return { searchQueries, searchResults, citations };
}

const YOUTUBE_REGEX =
	/^(?:https?:\/\/)?(?:www\.)?(?:youtube\.com\/(?:watch\?v=|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/;

/** What is asked of Gemini, and with which of its tools. */
function requestOf(ask: Ask): { parts: Raw[]; tools: Raw[] } {
	if (ask.tool === "web_search") {
		return {
			parts: [{ text: searchPrompt(ask) }],
			tools: ask.urls.length > 0 ? [{ googleSearch: {} }, { urlContext: {} }] : [{ googleSearch: {} }],
		};
	}
	// Gemini watches a YouTube video given as a file; every other address goes through URL Context.
	const videos = ask.urls.filter((url) => YOUTUBE_REGEX.test(url));
	const pages = ask.urls.filter((url) => !YOUTUBE_REGEX.test(url));
	return {
		parts: [
			...videos.map((url) => ({ fileData: { fileUri: url, mimeType: "video/mp4" } })),
			{ text: pages.length > 0 ? `${ask.query}\n\nURLs:\n${pages.join("\n")}` : ask.query },
		],
		tools: [{ urlContext: {} }],
	};
}

/** A search, or a look at addresses, in Gemini's protocol. */
export function googleSearch(ask: Ask): Adapter {
	let accumulatedText = "";
	let groundingMetadata: Raw;
	let urlContextMetadata: Raw;
	return {
		// The parameters of Google's SDK, which writes the body from them.
		payload: (built: Raw) => {
			const { parts, tools } = requestOf(ask);
			return { ...built, contents: [{ role: "user", parts }], config: { ...built.config, tools } };
		},
		event: (chunk: Raw) => {
			const candidate = chunk.candidates?.[0];
			for (const part of candidate?.content?.parts ?? []) {
				if (!part.text || part.thought === true) continue;
				accumulatedText += part.text;
				ask.progress(part.text);
			}
			if (candidate?.groundingMetadata) groundingMetadata = candidate.groundingMetadata;
			if (candidate?.urlContextMetadata) urlContextMetadata = candidate.urlContextMetadata;
		},
		result: async (): Promise<StreamResult> => {
			const searchDetails = extractGoogleSearchDetails(groundingMetadata);
			await resolveGoogleGroundingRedirectUrls(searchDetails.searchResults, searchDetails.citations, ask.signal);
			const searchResults = sanitizeSearchResults(searchDetails.searchResults);
			const citations = sanitizeSearchResults(searchDetails.citations);
			return {
				text: accumulatedText || "No answer available.",
				sources: deriveSources(searchResults, citations),
				providerKind: "google",
				nativeSearchUsed: searchDetails.searchQueries.length > 0 || searchResults.length > 0,
				nativeSearchEvents:
					searchDetails.searchQueries.length > 0 ? ["google.groundingMetadata.webSearchQueries"] : [],
				searchQueries: searchDetails.searchQueries,
				searchResults,
				citations,
				groundingMetadata,
				urlContextMetadata,
			};
		},
	};
}

// --- Citation Processing (byte-safe) ---

export function applyCitations(text: string, groundingMetadata: Raw): { text: string; sources: Source[] } {
	const chunks = groundingMetadata?.groundingChunks || [];
	const supports = groundingMetadata?.groundingSupports || [];

	const sources = chunks
		.filter((c: Raw) => c.web)
		.map((c: Raw) => ({ title: c.web.title || "Unknown", url: c.web.uri || "" }));

	if (!supports.length || !sources.length) return { text, sources };

	// Collect insertions, sort descending
	const insertions = supports
		.filter((s: Raw) => s.segment?.endIndex !== undefined && s.groundingChunkIndices?.length)
		.map((s: Raw) => ({
			index: s.segment.endIndex,
			marker: s.groundingChunkIndices.map((i: number) => `[${i + 1}]`).join(""),
		}))
		.sort((a: Raw, b: Raw) => b.index - a.index);

	// Byte-safe insertion
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const bytes = encoder.encode(text);

	const parts: Uint8Array[] = [];
	let lastIndex = bytes.length;

	for (const ins of insertions) {
		const pos = Math.min(ins.index, lastIndex);
		if (pos < lastIndex) parts.unshift(bytes.subarray(pos, lastIndex));
		parts.unshift(encoder.encode(ins.marker));
		lastIndex = pos;
	}
	if (lastIndex > 0) parts.unshift(bytes.subarray(0, lastIndex));

	const total = parts.reduce((acc, p) => acc + p.length, 0);
	const final = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		final.set(part, offset);
		offset += part.length;
	}

	return { text: decoder.decode(final), sources };
}
