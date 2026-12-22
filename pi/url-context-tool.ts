// Whether a pi session offers `url_context`: only while its model is a Gemini one, as the tool works on no other. Each pi
// session has its own tools and its own model, a subagent's too, so there is no other conversation to look at.
//
// The tool taken away here is given back here, while one the user or another extension switched off stays off. pi
// restores a branch's tools from its transcript, where the two look the same, so the branch also keeps which it was.
// The transcript has a change only once a message follows it, and an entry here is there at once: `restore` minds that.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { URL_CONTEXT } from "../names.ts";
import { supportsUrlContext } from "../native/kinds.ts";

/** The type of the session's entries that say whether the tool is taken away; the model never sees them. */
const ENTRY = "pi-roam-web-search.url-context";

type Entry = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>[number];

export class UrlContextTool {
	private readonly pi: Pick<ExtensionAPI, "appendEntry" | "getActiveTools" | "setActiveTools">;
	/** Whether the tool is off because it was taken away here. */
	private taken = false;
	/** What the branch's latest entry says of that. */
	private kept = false;

	constructor(pi: Pick<ExtensionAPI, "appendEntry" | "getActiveTools" | "setActiveTools">) {
		this.pi = pi;
	}

	/** Reads what the branch now open says, then follows its model. */
	restore({ model, sessionManager }: Pick<ExtensionContext, "model" | "sessionManager">): void {
		const branch = sessionManager.getBranch();
		const at = branch.findLastIndex((entry) => entry.type === "custom" && entry.customType === ENTRY);
		const last = branch[at];
		this.kept = last?.type === "custom" && (last.data as { taken?: unknown } | undefined)?.taken === true;
		// Given back, but closed before the transcript could have it: pi restored the tool as it was, taken away. A
		// message of the user's gives pi the chance, and none is told where the user switched the tool off again.
		const lost =
			at >= 0 &&
			!this.kept &&
			!branch
				.slice(at + 1)
				.some((entry) => tellsOfTool(entry) || (entry.type === "message" && entry.message.role === "user"));
		this.taken = this.kept || lost;
		// pi offers a tool the transcript never tells of, so there is nothing to keep, and the session stays as it is;
		// unless an entry is there, which has to stay right.
		this.follow(model, at >= 0 || branch.some(tellsOfTool));
	}

	/** Offers the tool or takes it away, as `model` needs, and keeps in the session which it was unless `keep` is off. */
	follow(model: ExtensionContext["model"], keep = true): void {
		const active = this.pi.getActiveTools();
		const offered = active.includes(URL_CONTEXT);
		if (model !== undefined && supportsUrlContext(model)) {
			if (this.taken && !offered) this.pi.setActiveTools([...active, URL_CONTEXT]);
			this.taken = false;
		} else if (offered) {
			this.pi.setActiveTools(active.filter((name) => name !== URL_CONTEXT));
			this.taken = true;
		}
		if (!keep || this.taken === this.kept) return;
		this.kept = this.taken;
		this.pi.appendEntry(ENTRY, { taken: this.taken });
	}
}

/** Whether `entry` is one in which pi noted that the tool came or went. */
function tellsOfTool(entry: Entry): boolean {
	if (entry.type !== "message" || entry.message.role !== "system") return false;
	const { toolsAdded = [], toolsRemoved = [] } = entry.message;
	return [...toolsAdded, ...toolsRemoved].some(({ name }) => name === URL_CONTEXT);
}
