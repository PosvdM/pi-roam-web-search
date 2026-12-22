// Keeps keys out of the errors a tool shows. The tools never ask for a key: they learn the values from the headers of
// the requests they watch, only to cut them out of what a server or a transport may echo.

/** Headers whose values are the request code's own words, never a login's or a person's. */
const PLAIN = new Set([
	"accept",
	"accept-encoding",
	"accept-language",
	"anthropic-beta",
	"anthropic-dangerous-direct-browser-access",
	"anthropic-version",
	"content-encoding",
	"content-length",
	"content-type",
	"copilot-integration-id",
	"editor-plugin-version",
	"editor-version",
	"http-referer",
	"openai-beta",
	"openai-intent",
	"originator",
	"user-agent",
	"x-app",
	"x-goog-api-client",
	"x-initiator",
	"x-title",
]);

const SENSITIVE = /auth|key|token|secret|cookie|credential|password/i;

export class Secrets {
	readonly #values = new Set<string>();
	/** A secret too short to cut out without cutting ordinary words was sent: error texts are withheld whole. */
	#withhold = false;

	learn(headers: Headers): void {
		for (const [name, value] of headers) {
			if (PLAIN.has(name) || name.startsWith("x-stainless-")) continue;
			const sensitive = SENSITIVE.test(name);
			for (const form of [value, value.replace(/^\S+\s+/, "")]) {
				if (form.length >= (sensitive ? 4 : 8)) {
					this.#values.add(form);
					this.#values.add(encodeURIComponent(form));
					this.#values.add(JSON.stringify(form).slice(1, -1));
				} else if (sensitive && form.length > 0) this.#withhold = true;
			}
		}
	}

	redact(text: string): string {
		if (this.#withhold) return "The provider refused the request. Its answer isn't shown: it could quote a key.";
		let clean = text;
		// Longest first: a value inside another goes with it.
		for (const value of [...this.#values].sort((a, b) => b.length - a.length))
			clean = clean.replaceAll(value, "[redacted]");
		return clean;
	}
}
