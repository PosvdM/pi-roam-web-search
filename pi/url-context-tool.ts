// Whether a pi session offers `url_context`: only while its model is a Gemini one, as the tool works on no other. Each pi
// session has its own tools and its own model, a subagent's too, so there is no other conversation to look at.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { URL_CONTEXT } from "../names.ts";
import { supportsUrlContext } from "../native/kinds.ts";

export class UrlContextTool {
	private readonly pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">;
	/** Taken away here, so given back here. A tool the user or another extension switched off stays off. */
	private taken = false;

	constructor(pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">) {
		this.pi = pi;
	}

	/** Offers the tool or takes it away, as `model` needs. */
	follow(model: ExtensionContext["model"]): void {
		const active = this.pi.getActiveTools();
		const offered = active.includes(URL_CONTEXT);
		if (model !== undefined && supportsUrlContext(model)) {
			if (this.taken && !offered) this.pi.setActiveTools([...active, URL_CONTEXT]);
			this.taken = false;
		} else if (offered) {
			this.pi.setActiveTools(active.filter((name) => name !== URL_CONTEXT));
			this.taken = true;
		}
	}
}
