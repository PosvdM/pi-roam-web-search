// Ported from pi-web-search 1.7.0 (MIT, ttttmr, https://github.com/ttttmr/pi-web-search), src/providers/results.ts. See NOTICE.md.

import type { SearchResultDetail, Source } from "./types.ts";

export function pushUniqueString(values: string[], value: string | undefined | null) {
	if (!value || values.includes(value)) return;
	values.push(value);
}

export function pushUniqueSearchResult(results: SearchResultDetail[], result: SearchResultDetail) {
	const key = `${result.url || ""}\t${result.title || ""}\t${result.query || ""}\t${result.citedText || ""}\t${result.type || ""}`;
	const exists = results.some(
		(item) =>
			`${item.url || ""}\t${item.title || ""}\t${item.query || ""}\t${item.citedText || ""}\t${item.type || ""}` ===
			key,
	);
	if (!exists) results.push(result);
}

export function pushNativeSearchEvent(events: string[], event: string) {
	if (!events.includes(event)) events.push(event);
}

export function normalizeSearchUrl(url: string): string {
	try {
		const parsed = new URL(url);
		parsed.hash = "";
		if (!/(^|\.)youtube\.com$/i.test(parsed.hostname) && !/(^|\.)youtu\.be$/i.test(parsed.hostname)) {
			const removableParams = ["ref", "referral_type", "openLinerExtension", "_clear", "lang", "api-mode"];
			for (const name of removableParams) parsed.searchParams.delete(name);
			for (const name of [...parsed.searchParams.keys()]) {
				if (name.toLowerCase().startsWith("utm_")) parsed.searchParams.delete(name);
			}
		}
		const query = parsed.searchParams.toString();
		parsed.search = query ? `?${query}` : "";
		return parsed.toString();
	} catch {
		return url;
	}
}

export function titleFromUrl(url: string): string {
	try {
		const parsed = new URL(url);
		const lastSegment = parsed.pathname.split("/").filter(Boolean).pop();
		return lastSegment || parsed.hostname || url;
	} catch {
		return url;
	}
}

export function mergeSearchResultMetadata(results: SearchResultDetail[], extras: SearchResultDetail[]) {
	for (const extra of extras) {
		if (!extra.url) continue;
		const existing = results.find((item) => item.url === extra.url);
		if (!existing) continue;
		if (!existing.title && extra.title) existing.title = extra.title;
		if (!existing.query && extra.query) existing.query = extra.query;
		if (!existing.citedText && extra.citedText) existing.citedText = extra.citedText;
		if (!existing.status && extra.status) existing.status = extra.status;
		if (!existing.type && extra.type) existing.type = extra.type;
		if (!existing.source && extra.source) existing.source = extra.source;
	}
}

export function isLikelyJunkSearchUrl(url: string | undefined): boolean {
	if (!url) return true;
	try {
		const parsed = new URL(url);
		const decodedPath = decodeURIComponent(parsed.pathname).toLowerCase();
		const suspiciousSuffixes = [
			".gz",
			".zip",
			".tgz",
			".tar",
			".woff",
			".woff2",
			".ttf",
			".otf",
			".eot",
			".webm",
			".mp4",
			".mp3",
			".wav",
			".eps",
			".sql",
			".csv",
			".xls",
			".xlsx",
			".ppt",
			".pptx",
		];
		if (suspiciousSuffixes.some((suffix) => decodedPath.endsWith(suffix))) return true;
		if (decodedPath === "/%" || decodedPath.endsWith("/%")) return true;
		return false;
	} catch {
		return false;
	}
}

export function sanitizeSearchResults(results: SearchResultDetail[]): SearchResultDetail[] {
	const sanitized: SearchResultDetail[] = [];
	for (const result of results) {
		const normalizedUrl = result.url ? normalizeSearchUrl(result.url) : result.url;
		const normalized = { ...result, url: normalizedUrl };
		if (normalized.url && isLikelyJunkSearchUrl(normalized.url)) continue;
		pushUniqueSearchResult(sanitized, normalized);
	}
	return sanitized;
}

const UNTITLED = "Unknown";

/**
 * The sources an answer lists, each address once, and the number of each: a mark in the text is made from the number
 * given here, so the list is never sorted or filtered afterwards.
 */
export class SourceList {
	readonly sources: Source[] = [];

	/** The number of `source`, listed now if it is new; `undefined` for one that isn't listed (no page to read). */
	add({ title, url }: { title?: string; url?: string }): number | undefined {
		if (!url) return undefined;
		const address = normalizeSearchUrl(url);
		if (isLikelyJunkSearchUrl(address)) return undefined;
		const standIn = titleFromUrl(address);
		const at = this.sources.findIndex((source) => source.url === address);
		if (at < 0) return this.sources.push({ title: title || standIn, url: address });
		const known = this.sources[at]!;
		// The same page named later: a stream may give the address first and its title at the end.
		if (title && (known.title === standIn || known.title === UNTITLED)) known.title = title;
		return at + 1;
	}
}

/** A source's number, to be put into the text at `index`. */
export type Mark = { readonly index: number; readonly number: number };

/** `text` with each of `marks` at its place, once, in the order given; no text, no marks: they alone are no answer. */
export function insertMarks(text: string, marks: readonly Mark[]): string {
	if (text.trim() === "") return text;
	const places = new Map<number, Set<number>>();
	for (const { index, number } of marks) {
		const at = Math.max(0, Math.min(index, text.length));
		places.set(at, (places.get(at) ?? new Set()).add(number));
	}
	let result = text;
	for (const [at, numbers] of [...places].sort(([a], [b]) => b - a))
		result = result.slice(0, at) + [...numbers].map((number) => `[${number}]`).join("") + result.slice(at);
	return result;
}

/** An answer's text with its marks, and the sources they number. */
export type Cited = { text: string; sources: Source[] };

/** Grok cites in the text itself, as `[[1]](address)`: its numbers become the list's. */
export function numberInlineCitations(text: string, citations: ReadonlyArray<{ title: string; url: string }>): Cited {
	const list = new SourceList();
	for (const citation of citations) list.add(citation);
	const numbered = text.replace(/\[\[\d+\]\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g, (_mark, url: string) => {
		const number = list.add({ url });
		return number === undefined ? `[${titleFromUrl(url)}](${url})` : `[[${number}]](${url})`;
	});
	return { text: numbered, sources: list.sources };
}

/** Marks each citation at its end in the text; one without a place is only listed. */
export function applyIndexCitations(
	text: string,
	citations: ReadonlyArray<{ endIndex?: number; title: string; url: string }>,
): Cited {
	const list = new SourceList();
	const marks: Mark[] = [];
	const placed = citations.filter(({ endIndex }) => endIndex !== undefined);
	for (const citation of [...placed, ...citations.filter(({ endIndex }) => endIndex === undefined)]) {
		const number = list.add(citation);
		if (number !== undefined && citation.endIndex !== undefined) marks.push({ index: citation.endIndex, number });
	}
	return { text: insertMarks(text, marks), sources: list.sources };
}

/** Marks each citation after the text it quotes; one whose quote isn't in the answer is only listed. */
export function applyTextCitations(
	text: string,
	citations: ReadonlyArray<{ citedText?: string; title: string; url: string }>,
): Cited {
	const list = new SourceList();
	const marks: Mark[] = [];
	for (const citation of citations) {
		const number = list.add(citation);
		const quote = citation.citedText?.trim();
		if (number === undefined || !quote) continue;
		const start = text.indexOf(quote);
		if (start >= 0) marks.push({ index: start + quote.length, number });
	}
	return { text: insertMarks(text, marks), sources: list.sources };
}

/** The sources of an answer that cites nothing: the pages its search found. */
export function sourcesOf(searchResults: readonly SearchResultDetail[]): Source[] {
	const list = new SourceList();
	for (const result of searchResults) list.add(result);
	return list.sources;
}
