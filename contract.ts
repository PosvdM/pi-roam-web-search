// The kind that gives a place's agents the two tools, one switch each. Pi seeds one, so every session has them unless
// a place hides it or overrides it.

import type { IdOf } from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { webSearchPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/** The tools' names, which are their switches too. */
export const WEB_SEARCH = "web_search";
export const URL_CONTEXT = "url_context";
export const WEB_SWITCHES = [WEB_SEARCH, URL_CONTEXT] as const;

export const WebToolsKind = webSearchPlugin.thing("tools", toolSwitches(WEB_SWITCHES, "Provider web search"));

export type WebToolsId = IdOf<typeof WebToolsKind>;
