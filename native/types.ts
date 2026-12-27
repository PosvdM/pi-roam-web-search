// Ported from pi-web-search 1.7.0 (MIT, ttttmr, https://github.com/ttttmr/pi-web-search), src/providers/types.ts. See NOTICE.md.

/** A provider's JSON as it came: read field by field, every field may be missing. */
// biome-ignore lint/suspicious/noExplicitAny: a provider's answer has no type here.
export type Raw = any;

export type ProviderKind = "google" | "openai" | "xai" | "anthropic" | "unsupported";

export interface Source {
	title: string;
	url: string;
}

export interface SearchResultDetail {
	title?: string;
	url?: string;
	query?: string;
	source?: string;
	pageAge?: string | null;
	citedText?: string;
	snippet?: string;
	status?: string;
	type?: string;
}

export interface NativeSearchCallDetail {
	id?: string;
	provider: ProviderKind;
	status?: string;
	actionType?: string;
	queries?: string[];
	urls?: string[];
}

export interface StreamResult {
	/** The answer with its marks; empty when the provider gave none. */
	text: string;
	sources?: Source[];
	providerKind?: ProviderKind;
	nativeSearchUsed?: boolean;
	nativeSearchEvents?: string[];
	nativeSearchCalls?: NativeSearchCallDetail[];
	searchQueries?: string[];
	searchResults?: SearchResultDetail[];
	citations?: SearchResultDetail[];
	urlContextMetadata?: Raw;
	/** Why the answer ends before its end: the model's output limit, or a turn the provider paused. */
	incomplete?: "length" | "pause_turn";
}
