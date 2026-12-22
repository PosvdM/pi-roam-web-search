// The kind's switches in Settings, and the two tools' lines in the transcript.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CheckRow, SearchIcon } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { type CardCall, type Label, toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { URL_CONTEXT, WEB_SEARCH, WEB_SWITCHES, WebToolsKind } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	switchesPage(self, WebToolsKind, {
		makeRow: CheckRow,
		title: messages.message("kindTitle"),
		icon: SearchIcon,
		switches: WEB_SWITCHES,
		note: messages.message("toolsNote"),
		hiddenLine: messages.message("toolsHidden"),
		labels: {
			web_search: { label: messages.message("toolSearch"), line: messages.message("toolSearchLine") },
			url_context: { label: messages.message("toolUrls"), line: messages.message("toolUrlsLine") },
		},
	});
	toolCard(self, WEB_SEARCH, {
		describe: (call) => searchLabel(call, "cardSearched"),
		running: (call) => searchLabel(call, "cardSearching"),
	});
	toolCard(self, URL_CONTEXT, {
		describe: () => ({ kind: "tool", verb: messages.message("cardRead") }),
		running: () => ({ kind: "tool", verb: messages.message("cardReading") }),
	});
});

function searchLabel(call: CardCall, verb: "cardSearched" | "cardSearching"): Label {
	const query = call.args.kind === "object" ? call.args.value.query : undefined;
	return typeof query === "string"
		? { kind: "tool", verb: messages.message(verb, query), object: query }
		: { kind: "tool", verb: messages.message(`${verb}Nothing`) };
}
