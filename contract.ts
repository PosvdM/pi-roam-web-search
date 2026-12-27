// The kind that gives a place's agents the tools, one switch each. Pi seeds one, so every session has them unless
// a place hides it or overrides it.

import { admin, bool, type IdOf, obj, str } from "@earendil-works/pi-roam/v1";
import { switchSchemas, toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { messages } from "./messages.ts";
import { URL_CONTEXT, WEB_FETCH, WEB_SEARCH } from "./names.ts";
import { webSearchPlugin } from "./plugin.ts";
export { messages };

export { URL_CONTEXT, WEB_FETCH, WEB_SEARCH };

/** The tools' switches, named as the tools are. */
const original = [WEB_SEARCH, URL_CONTEXT] as const;
export const WEB_SWITCHES = [...original, WEB_FETCH] as const;
const V1 = webSearchPlugin.thing("tools", toolSwitches(original, "Provider web search"));
const { Tool, Disabled } = switchSchemas(WEB_SWITCHES);
export const WebToolsKind = V1.evolve(
	(e) => e.state("disabled", Disabled).method("switchTool", obj({ tool: Tool, on: bool() }), Disabled),
	{ input: obj({ disabled: Disabled }) },
);

export const ChromeRead = webSearchPlugin.request("chrome-read", {
	version: 1,
	input: obj({ url: str({ max: 2048 }) }),
	answer: obj({ allow: bool() }),
	answeredBy: { atLeast: admin },
	raisedBy: "agents",
	workerRaise: true,
	notice: false,
	title: messages.message("chromePermission"),
	describe: ({ url }) => url,
	waiting: "Waiting for permission to read an open Chrome tab",
});

export type WebToolsId = IdOf<typeof WebToolsKind>;
