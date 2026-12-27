// The kind on the server: its switches, a value per thing.

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import { serveRequestTypes } from "@earendil-works/pi-roam/v1/server";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { ChromeRead, WEB_FETCH, WEB_SEARCH, WEB_SWITCHES, WebToolsKind } from "./contract.ts";
import { webSearchPlugin } from "./plugin.ts";

const Switches = webSearchPlugin.thingValue(WebToolsKind, "switches", {
	...switchesValue(WEB_SWITCHES),
	version: 2,
	// 旧设置禁用了搜索时，不在升级后自动开放新的联网工具。
	migrate: (old) => {
		const off = old as string[];
		return off.includes(WEB_SEARCH) ? [...off, WEB_FETCH] : off;
	},
});

export default defineFacet((host, self) => {
	serveRequestTypes(self, [ChromeRead]);
	serveToolSwitches(host, WebToolsKind, WEB_SWITCHES, Switches);
});
