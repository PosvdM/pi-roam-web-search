// The two tools in pi, as an extension. pi's `ctx.modelRegistry` sends a request as Pi Roam's `Models` does, through the
// model provider's own code, so everything but the tools' form is shared with the plugin (`answer.ts`). Nothing here,
// or in what this loads, may import Pi Roam's code: pi is installed without it.

import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionAPI,
	ExtensionContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { truncateHead } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type Answer, answer, firstLine, noModel } from "../answer.ts";
import { MAX_URLS, URL_CONTEXT, URL_CONTEXT_TEXT, WEB_SEARCH, WEB_SEARCH_TEXT } from "../names.ts";
import type { Ask } from "../native/adapter.ts";
import { UrlContextTool } from "./url-context-tool.ts";

type Result = AgentToolResult<unknown>;

/** The least time between two updates of a running call: each carries the whole text so far. */
const UPDATE_MS = 100;

export default function webSearch(pi: ExtensionAPI): void {
	const run = async (
		asked: Pick<Ask, "tool" | "query" | "urls">,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<unknown> | undefined,
		ctx: ExtensionContext,
	): Promise<Result> => {
		const { model, modelRegistry } = ctx;
		if (model === undefined) return given(noModel());
		const thinkingLevel = pi.getThinkingLevel();
		const running = new Running(onUpdate);
		running.add(firstLine(asked));
		try {
			return given(
				await answer(
					{
						models: modelRegistry,
						model,
						provider: modelRegistry.getProviderDisplayName(model.provider),
						session: ctx.sessionManager.getSessionId(),
					},
					{
						...asked,
						thinkingLevelOn: (sent) => clampThinkingLevel(sent, thinkingLevel),
						signal: signal ?? new AbortController().signal,
						progress: (text) => running.add(text),
					},
				),
			);
		} finally {
			running.end();
		}
	};

	pi.registerTool({
		name: WEB_SEARCH,
		label: "Web Search",
		description: WEB_SEARCH_TEXT.description,
		parameters: Type.Object({
			query: Type.String({ description: WEB_SEARCH_TEXT.query }),
			urls: Type.Optional(Type.Array(Type.String(), { description: WEB_SEARCH_TEXT.urls, maxItems: MAX_URLS })),
		}),
		execute: (_id, { query, urls = [] }, signal, onUpdate, ctx) =>
			run({ tool: "web_search", query, urls }, signal, onUpdate, ctx),
		renderCall: (args, theme) => callLine(WEB_SEARCH, args, theme),
		renderResult: (result, { expanded, isPartial }, theme, { isError }) =>
			resultText(result, expanded || isPartial, isError, theme),
	});
	pi.registerTool({
		name: URL_CONTEXT,
		label: "URL Context",
		description: URL_CONTEXT_TEXT.description,
		parameters: Type.Object({
			query: Type.String({ description: URL_CONTEXT_TEXT.query }),
			urls: Type.Array(Type.String(), {
				description: URL_CONTEXT_TEXT.urls,
				minItems: 1,
				maxItems: MAX_URLS,
			}),
		}),
		execute: (_id, { query, urls }, signal, onUpdate, ctx) =>
			run({ tool: "url_context", query, urls }, signal, onUpdate, ctx),
		renderCall: (args, theme) => callLine(URL_CONTEXT, args, theme),
		renderResult: (result, { expanded, isPartial }, theme, { isError }) =>
			resultText(result, expanded || isPartial, isError, theme),
	});

	const urlContext = new UrlContextTool(pi);
	pi.on("session_start", (_event, ctx) => urlContext.follow(ctx.model));
	pi.on("session_tree", (_event, ctx) => urlContext.follow(ctx.model));
	pi.on("model_select", (event) => urlContext.follow(event.model));
}

/** The text of a call that still runs, shown whole at each update. */
class Running {
	private text = "";
	private shownAt = Number.NEGATIVE_INFINITY;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly onUpdate: AgentToolUpdateCallback<unknown> | undefined;

	constructor(onUpdate: AgentToolUpdateCallback<unknown> | undefined) {
		this.onUpdate = onUpdate;
	}

	add(text: string): void {
		this.text += text;
		if (this.timer !== undefined) return;
		const wait = this.shownAt + UPDATE_MS - performance.now();
		if (wait <= 0) this.show();
		else this.timer = setTimeout(() => this.show(), wait);
	}

	/** Shows nothing more: pi takes no update once the call has its result. */
	end(): void {
		clearTimeout(this.timer);
	}

	private show(): void {
		this.timer = undefined;
		this.shownAt = performance.now();
		this.onUpdate?.({ content: [{ type: "text", text: this.text }], details: undefined });
	}
}

/** The answer in pi's form, within the bound of pi's own tools: 50 KB and 2000 lines, the start kept. */
function given({ text, ...rest }: Answer): Result & { isError?: boolean } {
	const cut = truncateHead(text);
	const shown = cut.truncated
		? `${cut.content}\n\n[Cut to the first ${cut.outputLines} of ${cut.totalLines} lines.]`
		: text;
	return { ...rest, content: [{ type: "text", text: shown }] };
}

function callLine(name: string, { query, urls }: { query?: string; urls?: string[] }, theme: Theme): Text {
	const count = urls?.length ?? 0;
	const more = count > 0 ? theme.fg("muted", ` + ${count} URL${count === 1 ? "" : "s"}`) : "";
	return new Text(`${theme.fg("toolTitle", theme.bold(name))} ${theme.fg("accent", query || "…")}${more}`, 0, 0);
}

/** An answer folded is one line, how many sources it has; an error is always whole. */
function resultText({ content, details }: Result, whole: boolean, isError: boolean, theme: Theme): Text {
	if (!whole && !isError) {
		const count = (details as { sources?: unknown[] } | undefined)?.sources?.length ?? 0;
		return new Text(theme.fg("muted", `${count} source${count === 1 ? "" : "s"}`), 0, 0);
	}
	const text = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
	return new Text(theme.fg(isError ? "error" : "toolOutput", text), 0, 0);
}
