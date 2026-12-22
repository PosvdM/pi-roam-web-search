// Whether a pi session offers `url_context`: only while its model is a Gemini one, as the tool works on no other. Each pi
// session has its own tools and its own model, a subagent's too, so there is no other conversation to look at.
//
// The tool taken away here is given back here, while one the user or another extension switched off stays off. pi
// restores a branch's tools from its transcript, where the two look the same, so the branch also keeps which it was.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { URL_CONTEXT } from "../names.ts";
import { supportsUrlContext } from "../native/kinds.ts";

/** The type of the session's entries that say whether the tool is taken away; the model never sees them. */
const ENTRY = "pi-roam-web-search.url-context";

export class UrlContextTool {
	private readonly pi: Pick<ExtensionAPI, "appendEntry" | "getActiveTools" | "setActiveTools">;
	/** Whether the tool is off because it was taken away here, as the branch's latest entry says. */
	private taken = false;

	constructor(pi: Pick<ExtensionAPI, "appendEntry" | "getActiveTools" | "setActiveTools">) {
		this.pi = pi;
	}

	/** Reads what the branch now open says, then follows its model. */
	restore({ model, sessionManager }: Pick<ExtensionContext, "model" | "sessionManager">): void {
		const entry = sessionManager.getBranch().findLast((one) => one.type === "custom" && one.customType === ENTRY);
		this.taken = entry?.type === "custom" && (entry.data as { taken?: unknown } | undefined)?.taken === true;
		this.follow(model);
	}

	/** Offers the tool or takes it away, as `model` needs. */
	follow(model: ExtensionContext["model"]): void {
		const active = this.pi.getActiveTools();
		const offered = active.includes(URL_CONTEXT);
		if (model !== undefined && supportsUrlContext(model)) {
			if (this.taken && !offered) this.pi.setActiveTools([...active, URL_CONTEXT]);
			this.keep(false);
		} else if (offered) {
			this.pi.setActiveTools(active.filter((name) => name !== URL_CONTEXT));
			this.keep(true);
		}
	}

	private keep(taken: boolean): void {
		if (taken === this.taken) return;
		this.taken = taken;
		this.pi.appendEntry(ENTRY, { taken });
	}
}
