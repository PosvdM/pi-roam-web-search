// The kind that gives a place's agents the two tools, one switch each. Pi seeds one, so every session has them unless
// a place hides it or overrides it.

import type { IdOf } from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { URL_CONTEXT, WEB_SEARCH } from "./names.ts";
import { webSearchPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

export { URL_CONTEXT, WEB_SEARCH };

/** The tools' switches, named as the tools are. */
export const WEB_SWITCHES = [WEB_SEARCH, URL_CONTEXT] as const;

export const WebToolsKind = webSearchPlugin.thing("tools", toolSwitches(WEB_SWITCHES, "Provider web search"));

export type WebToolsId = IdOf<typeof WebToolsKind>;
