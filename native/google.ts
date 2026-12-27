// Ported from pi-web-search 1.7.0 (MIT, ttttmr, https://github.com/ttttmr/pi-web-search), src/providers/google.ts.
// See NOTICE.md.

import { type Adapter, type Ask, searchPrompt } from "./adapter.ts";
import {
	insertMarks,
	type Mark,
	pushUniqueSearchResult,
	pushUniqueString,
	SourceList,
	sanitizeSearchResults,
	titleFromUrl,
} from "./results.ts";
import type { Raw, SearchResultDetail, StreamResult } from "./types.ts";

/** A page the search found. */
type Web = { title: string; url: string; snippet?: string };

/** A piece of the answer, by its end (in bytes of UTF-8), and the pages it rests on. */
type Support = { readonly endIndex?: number; readonly text?: string; readonly webs: readonly Web[] };

function isGoogleGroundingRedirect(url: string | undefined): boolean {
	return !!url && /^https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\//.test(url);
}

/** How long all redirects together may take: past it, the addresses stay as Google gave them. */
const REDIRECTS_MS = 10_000;

/** Gives each of `webs` the address its redirect leads to; rejects with the signal's reason once it is aborted. */
async function resolveGoogleGroundingRedirectUrls(webs: readonly Web[], signal: AbortSignal): Promise<void> {
	const redirectUrls = webs.map(({ url }) => url).filter(isGoogleGroundingRedirect);
	if (redirectUrls.length === 0) return;

	const resolved = new Map<string, string>();
	const within = AbortSignal.any([signal, AbortSignal.timeout(REDIRECTS_MS)]);
	await Promise.all(
		redirectUrls.map(async (url) => {
			try {
				const response = await fetch(url, { method: "HEAD", redirect: "manual", signal: within });
				const location = response.headers.get("location");
				if (location) resolved.set(url, location);
			} catch {
				// Ignore redirect resolution failures and keep the original URL.
			}
		}),
	);

	signal.throwIfAborted();

	for (const web of webs) {
		const canonicalUrl = resolved.get(web.url);
		if (canonicalUrl === undefined) continue;
		web.url = canonicalUrl;
		if (web.title === "Unknown") web.title = titleFromUrl(canonicalUrl);
	}
}

/**
 * What all of a stream's grounding metadata says together. It may come in one piece, in several, or be followed by an
 * empty one, so nothing said once is dropped. A support names its pages by their place in a list of chunks: its own
 * piece's, or else the nearest one's.
 */
function readGrounding(
	pieces: readonly Raw[],
	resultsOnly = false,
): { searchQueries: string[]; webs: Web[]; supports: Support[] } {
	const searchQueries: string[] = [];
	const webs = new Map<string, Web>();
	const supports: Support[] = [];
	const webOf = (chunk: Raw): Web | undefined => {
		const url = chunk?.web?.uri;
		if (!url) return undefined;
		let web = webs.get(url);
		if (web === undefined) {
			web = { title: chunk.web.title || "Unknown", url };
			webs.set(url, web);
		}
		if (resultsOnly && !web.snippet) web.snippet = chunk.web.snippet;
		return web;
	};
	const lists: Raw[][] = pieces.map(({ groundingChunks }) => groundingChunks ?? []);
	const given = (list: Raw[]) => list.length > 0;
	for (const [at, piece] of pieces.entries()) {
		for (const query of piece.webSearchQueries ?? []) pushUniqueString(searchQueries, query);
		for (const chunk of lists[at]!) webOf(chunk);
		const chunks = lists.slice(0, at + 1).findLast(given) ?? lists.slice(at + 1).find(given) ?? [];
		for (const support of piece.groundingSupports ?? [])
			supports.push({
				endIndex: support?.segment?.endIndex,
				text: support?.segment?.text,
				webs: (support?.groundingChunkIndices ?? [])
					.map((index: number) => webOf(chunks[index]))
					.filter((web: Web | undefined) => web !== undefined),
			});
	}
	return { searchQueries, webs: [...webs.values()], supports };
}

/** Where byte `end` of `bytes` (UTF-8) is in its text; inside a character, after it. */
function indexOfByte(bytes: Uint8Array, end: number): number {
	let at = Math.max(0, end);
	while (at < bytes.length && (bytes[at]! & 0xc0) === 0x80) at++;
	return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, at)).length;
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

/** The chunks of a streamed answer's body. */
function chunksIn(body: string): Raw[] {
	return body.split(/\r?\n/).flatMap((line) => {
		if (!line.startsWith("data:")) return [];
		try {
			return [JSON.parse(line.slice(5))];
		} catch {
			return [];
		}
	});
}

/** A search, or a look at addresses, in Gemini's protocol. */
export function googleSearch(ask: Ask): Adapter {
	let accumulatedText = "";
	const grounding: Raw[] = [];
	/** What became of each address, by it: the latest word on it. */
	const retrievals = new Map<string, Raw>();
	const readRetrievals = (candidate: Raw) => {
		const metadata = candidate?.urlContextMetadata ?? candidate?.url_context_metadata;
		for (const entry of metadata?.urlMetadata ?? metadata?.url_metadata ?? [])
			retrievals.set(entry.retrievedUrl ?? entry.retrieved_url ?? entry.url, entry);
	};
	let body: Promise<string | undefined> | undefined;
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
			if (candidate?.groundingMetadata) grounding.push(candidate.groundingMetadata);
			readRetrievals(candidate);
		},
		// Google's SDK drops the `url_context_metadata` some gateways send, before the events are made.
		...(ask.tool === "url_context" || ask.urls.length > 0
			? {
					body: (text: Promise<string | undefined>) => {
						body = text;
					},
				}
			: {}),
		result: async (said: string): Promise<StreamResult> => {
			const { searchQueries, webs, supports } = readGrounding(grounding, ask.resultsOnly);
			await resolveGoogleGroundingRedirectUrls(webs, ask.signal);
			if (retrievals.size === 0)
				for (const chunk of chunksIn((await body) ?? "")) readRetrievals(chunk?.candidates?.[0]);

			const text = accumulatedText.trim() === "" ? said : accumulatedText;
			const bytes = new TextEncoder().encode(text);
			const list = new SourceList();
			const marks: Mark[] = [];
			const citations: SearchResultDetail[] = [];
			const inOrder = supports.toSorted((a, b) => (a.endIndex ?? Infinity) - (b.endIndex ?? Infinity) || 0);
			for (const support of inOrder) {
				for (const web of support.webs) {
					const number = list.add(web);
					if (number !== undefined && support.endIndex !== undefined)
						marks.push({ index: indexOfByte(bytes, support.endIndex), number });
					pushUniqueSearchResult(citations, {
						...web,
						citedText: support.text,
						source: "google.groundingSupports",
						type: "citation",
					});
				}
			}
			for (const web of webs) list.add(web);
			const searchResults = sanitizeSearchResults(
				webs.map((web) => ({ ...web, source: "google.groundingChunks", type: "web" })),
			);
			return {
				text: insertMarks(text, marks),
				sources: list.sources,
				providerKind: "google",
				nativeSearchUsed: searchQueries.length > 0 || searchResults.length > 0,
				nativeSearchEvents: searchQueries.length > 0 ? ["google.groundingMetadata.webSearchQueries"] : [],
				searchQueries,
				searchResults: ask.resultsOnly ? webs : searchResults,
				citations: sanitizeSearchResults(citations),
				urlContextMetadata: { urlMetadata: [...retrievals.values()] },
			};
		},
	};
}
