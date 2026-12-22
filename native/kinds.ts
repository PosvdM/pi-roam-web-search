// Ported from pi-web-search 1.7.0 (MIT, ttttmr, https://github.com/ttttmr/pi-web-search), src/providers/config.ts.
// See NOTICE.md.

import type { Api, Model } from "@earendil-works/pi-roam/v1";
import type { ProviderKind } from "./types.ts";

/**
 * What the choice reads of a model. `provider` is pi-ai's provider id where the request code hands the model over
 * (`xai`), and the model provider thing's id everywhere else.
 */
export type ModelFacts = Pick<Model<Api>, "id" | "api" | "provider"> & { readonly compat?: unknown };

/** The protocols a search can be made in, as an error lists them. */
export const SUPPORTED =
	"anthropic-messages, openai-responses, azure-openai-responses, openai-codex-responses, google-generative-ai";

/** Whose search a model uses: its protocol's. */
export function providerKindOf(model: ModelFacts): ProviderKind {
	switch (model.api) {
		case "google-generative-ai":
			return "google";
		case "openai-responses":
			return model.provider === "xai" ? "xai" : "openai";
		case "azure-openai-responses":
		case "openai-codex-responses":
			return "openai";
		case "anthropic-messages":
			return "anthropic";
		default:
			return "unsupported";
	}
}

/** Whether `url_context` works on a model: only Gemini's protocol has URL Context. */
export function supportsUrlContext(model: ModelFacts): boolean {
	return providerKindOf(model) === "google";
}

export type SearchDialect = "grok" | "openai";

/**
 * The shape of a Responses request. Grok also comes through gateways whose provider isn't xAI; it rejects
 * `web_search_call.results` with 400 and cites inline. `compat.webSearchDialect` in the configuration decides over
 * the model's id.
 */
export function searchDialectOf(model: ModelFacts): SearchDialect {
	const override = (model.compat as { webSearchDialect?: unknown } | undefined)?.webSearchDialect;
	if (override === "grok" || override === "openai") return override;
	if (providerKindOf(model) === "xai") return "grok";
	return /^grok([.-]|$)/i.test(model.id) ? "grok" : "openai";
}
