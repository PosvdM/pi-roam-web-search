// What Pi Roam and pi both tell the model about the two tools. Imports nothing, so that the page and both hosts can
// load it. Names, parameters and descriptions are pi-web-search 1.7.0's (MIT, ttttmr,
// https://github.com/ttttmr/pi-web-search). See NOTICE.md.

export const WEB_SEARCH = "web_search";
export const URL_CONTEXT = "url_context";

/** The most addresses a call takes. */
export const MAX_URLS = 20;

export const WEB_SEARCH_TEXT = {
	description:
		"Search the web using the current supported provider (Google Gemini, xAI Grok, OpenAI, Anthropic, or " +
		"OpenCode Zen/Go). Optionally include URLs to analyze alongside search results.",
	query: "The search query or question to answer",
	urls: "Additional URLs to analyze along with search (up to 20)",
} as const;

export const URL_CONTEXT_TEXT = {
	description:
		"Analyze the content of up to 20 public URLs using provider-native URL retrieval (Gemini URL " +
		"Context). Supports web pages, documents, images and YouTube videos.",
	query: "Question or task to perform on the URLs",
	urls: "Public URLs to analyze (web pages, documents, images, YouTube videos, etc).",
} as const;
