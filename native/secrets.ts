// Keeps keys out of the errors a tool shows. The tools never ask for a key: they learn the values from the requests
// they watch (headers and address), only to cut them out of what a server or a transport may echo.
//
// The rule for headers is Roam's own (its providers plugin's `held-provider.ts`): every value is cut out, and one too
// short to cut out without cutting ordinary words withholds the text whole.

/** Headers of the protocols themselves: their values are ordinary words of an error. */
const PROTOCOL = new Set([
	"accept",
	"accept-encoding",
	"accept-language",
	"anthropic-beta",
	"anthropic-dangerous-direct-browser-access",
	"anthropic-version",
	"content-encoding",
	"content-length",
	"content-type",
	"copilot-vision-request",
	"openai-beta",
	"openai-intent",
	"x-goog-api-client",
	"x-initiator",
	"x-server-timeout",
]);

/** Headers that name the client. A person may put anything there, so a long value is cut out; a short one is a name. */
const CLIENT = new Set([
	"copilot-integration-id",
	"editor-plugin-version",
	"editor-version",
	"http-referer",
	"originator",
	"user-agent",
	"x-app",
	"x-billing-invoke-origin",
	"x-opencode-client",
	"x-openrouter-categories",
	"x-openrouter-title",
	"x-title",
]);

/** The shortest value cut out of a text, and the shortest of a client's name. */
const SECRET_MIN = 4;
const CLIENT_MIN = 8;

/** The names of an address's parameters that carry a login. */
const SENSITIVE_PARAMETER = /auth|key|token|secret|cookie|credential|pass|pwd|session|^code$|(^|[-_])sig(nature)?$/i;

const WITHHELD = "The provider refused the request. Its answer isn't shown: it could quote a key.";

/** How pi-ai ends an error text it shortened. */
const SHORTENED = /\.\.\. \[truncated \d+ chars\]/;

export class Secrets {
	readonly #values = new Set<string>();
	/** A secret too short to cut out was sent: error texts are withheld whole. */
	#withhold = false;

	/** Learns a request's address and headers. */
	learn(url: string, headers: Headers): void {
		this.#address(url);
		for (const [name, value] of headers) {
			if (PROTOCOL.has(name) || name.startsWith("x-stainless-")) continue;
			if (CLIENT.has(name)) {
				if (value.length >= CLIENT_MIN) this.#values.add(value);
			} else if (name === "cookie") this.#cookies(value);
			else {
				this.#secret(value);
				// "Bearer <key>": a server may echo the key alone.
				if (name.endsWith("authorization")) this.#secret(value.replace(/^\S+\s+/, ""));
			}
		}
	}

	/**
	 * `text` without the learned values, whole: shorten it only afterwards, or a cut key would no longer be found. Never
	 * throws: a value too long for the engine makes a pattern it refuses in an error that quotes it, so the text is
	 * withheld.
	 */
	redact(text: string): string {
		if (this.#withhold) return WITHHELD;
		try {
			return this.#cut(text);
		} catch {
			return WITHHELD;
		}
	}

	#cut(text: string): string {
		// Longest first: a value inside another goes with it.
		const values = [...this.#values].sort((a, b) => b.length - a.length);
		if (values.length === 0) return text;
		const clean = text.replace(new RegExp(patternOf(values), "g"), "[redacted]");
		const end = clean.search(SHORTENED);
		return end < 0 ? clean : withoutCutValue(clean.slice(0, end), values) + clean.slice(end);
	}

	#secret(value: string): void {
		if (value.length >= SECRET_MIN) this.#values.add(value);
		else if (value.length > 0) this.#withhold = true;
	}

	/** Each cookie's value; a short one (`a=1`) is a setting, not a login, and goes with its name. */
	#cookies(header: string): void {
		for (const pair of header.split(";").map((part) => part.trim())) {
			const value = pair.slice(pair.indexOf("=") + 1).replace(/^"(.*)"$/, "$1");
			for (const form of value.length >= SECRET_MIN ? [value, decoded(value)] : [pair])
				if (form.length >= SECRET_MIN) this.#values.add(form);
		}
	}

	#address(url: string): void {
		if (!URL.canParse(url)) return;
		const { username, password, searchParams } = new URL(url);
		for (const form of [username, decoded(username)]) if (form.length >= SECRET_MIN) this.#values.add(form);
		for (const form of [password, decoded(password)]) this.#secret(form);
		for (const [name, value] of searchParams) if (SENSITIVE_PARAMETER.test(name)) this.#secret(value);
	}
}

function decoded(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

/**
 * Any of `values` in each way a server may write it: as it is, percent-encoded, and escaped in JSON (`\/`, `\"`,
 * `\u0026`), also JSON inside JSON.
 *
 * Escaping multiplies backslashes, so a run of them is matched whole, from its start and without giving any back (a
 * lookahead's group, taken again by its name): otherwise a text full of backslashes is tried in every division.
 */
function patternOf(values: readonly string[]): string {
	let runs = 0;
	const run = (least: number) => {
		const name = `run${runs++}`;
		return `(?<!\\\\)(?=(?<${name}>\\\\{${least},}))\\k<${name}>`;
	};
	const one = (value: string) =>
		(value.match(/\\+|[^\\]/gu) ?? [])
			.map((piece, at, pieces) => {
				if (/^[A-Za-z0-9]$/.test(piece)) return piece;
				if (piece.startsWith("\\")) {
					const count = piece.length;
					return `(?:${run(count)}|(?:\\\\+u${unicode("\\")}){${count}}|(?:${percent("\\")}){${count}})`;
				}
				const literal = piece.replace(/[.*+?^${}()|[\]/-]/, "\\$&");
				const escaped = `(?:${literal}|u${piece.split("").map(unicode).join("\\\\+u")})`;
				// A run before it is taken already where the value has a backslash there.
				const own = pieces[at - 1]?.startsWith("\\") === true ? escaped : `${run(0)}${escaped}`;
				return `(?:${[own, percent(piece), ...(piece === " " ? ["\\+"] : [])].join("|")})`;
			})
			.join("");
	return values.map(one).join("|");
}

/** A UTF-16 unit as JSON's `\u` names it. */
function unicode(unit: string): string {
	return anyCase(unit.charCodeAt(0).toString(16).padStart(4, "0"));
}

function percent(char: string): string {
	return [...new TextEncoder().encode(char)].map((byte) => `%${anyCase(byte.toString(16).padStart(2, "0"))}`).join("");
}

function anyCase(hex: string): string {
	return hex.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
}

/** `text`, cut short by someone else, without the start of a value it may end with. */
function withoutCutValue(text: string, values: readonly string[]): string {
	let cut = 0;
	for (const value of values)
		for (let length = value.length - 1; length >= SECRET_MIN && length > cut; length--)
			if (text.endsWith(value.slice(0, length))) cut = length;
	return cut === 0 ? text : `${text.slice(0, -cut)}[redacted]`;
}
