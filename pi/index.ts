// The tools in pi, as an extension. pi's `ctx.modelRegistry` sends a request as Pi Roam's `Models` does, through the
// model provider's own code, so everything but the tools' form is shared with the plugin (`answer.ts`). Nothing here,
// or in what this loads, may import Pi Roam's code: pi is installed without it.

import { stripVTControlCharacters } from "node:util";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionAPI,
	ExtensionContext,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, truncateHead } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type Answer, answer, firstLine, noModel } from "../answer.ts";
import { browserUrl, fetchPages } from "../fetch/read.ts";
import {
	FETCH_CHARS,
	FETCH_MODES,
	FETCH_PAGES,
	KEYWORD_CHARS,
	MAX_URLS,
	URL_CONTEXT,
	URL_CONTEXT_TEXT,
	WEB_FETCH,
	WEB_FETCH_TEXT,
	WEB_SEARCH,
	WEB_SEARCH_TEXT,
} from "../names.ts";
import type { Ask } from "../native/adapter.ts";
import { UrlContextTool } from "./url-context-tool.ts";

type Result = AgentToolResult<unknown>;

/** The least time between two updates of a running call: each carries the whole text so far. */
const UPDATE_MS = 100;

export default function webSearch(pi: ExtensionAPI): void {
	const run = async (
		asked: Pick<Ask, "tool" | "query" | "urls" | "resultsOnly">,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<unknown> | undefined,
		ctx: ExtensionContext,
	): Promise<Result> => {
		const { model, modelRegistry } = ctx;
		if (model === undefined) return given(noModel());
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
						thinkingLevel: pi.getThinkingLevel(),
						clampThinkingLevel,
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
			resultsOnly: Type.Optional(Type.Boolean({ description: WEB_SEARCH_TEXT.resultsOnly })),
			urls: Type.Optional(Type.Array(Type.String(), { description: WEB_SEARCH_TEXT.urls, maxItems: MAX_URLS })),
		}),
		execute: (_id, { query, urls = [], resultsOnly }, signal, onUpdate, ctx) =>
			run({ tool: "web_search", query, urls, resultsOnly }, signal, onUpdate, ctx),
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

	pi.registerTool({
		name: WEB_FETCH,
		label: "Web Fetch",
		reachesTools: ({ mode }) =>
			mode === "browser" ? ["mcp__chrome_blank"] : mode === "chrome" ? ["mcp__chrome_mine"] : [],
		description: WEB_FETCH_TEXT.description,
		parameters: Type.Object({
			mode: Type.Optional(
				Type.Union(
					FETCH_MODES.map((mode) => Type.Literal(mode)),
					{ description: WEB_FETCH_TEXT.mode },
				),
			),
			urls: Type.Array(Type.String(), { description: WEB_FETCH_TEXT.urls, minItems: 1, maxItems: FETCH_PAGES }),
			offset: Type.Optional(Type.Integer({ description: WEB_FETCH_TEXT.offset, minimum: 1 })),
			limit: Type.Optional(Type.Integer({ description: WEB_FETCH_TEXT.limit, minimum: 1, maximum: FETCH_CHARS })),
			keyword: Type.Optional(
				Type.String({ description: WEB_FETCH_TEXT.keyword, minLength: 1, maxLength: KEYWORD_CHARS }),
			),
		}),
		execute: async (_id, args, signal, _update, ctx) => {
			const url = browserUrl(args);
			if (
				args.mode === "chrome" &&
				url &&
				(!ctx.hasUI ||
					!(await ctx.ui.confirm(
						"允许读取一次日常 Chrome 中的这个标签页吗？",
						`${url}\n正文片段会发给当前对话的模型，浏览器工具的结果可能保留在本机。`,
						{ signal },
					)))
			)
				return given({
					isError: true,
					text: "Reading this Chrome tab requires interactive approval.",
					details: { error: "not_approved" },
				});
			return given(
				await fetchPages(args, signal ?? new AbortController().signal, async (name, input, within) => {
					const nested = await ctx.executeTool(name, input, { signal: within });
					return nested.isError ? undefined : (nested.result.structuredContent ?? nested.result);
				}),
			);
		},
		renderCall: ({ urls, keyword, mode }, theme) =>
			callLine(WEB_FETCH, { urls, query: [mode ?? "direct", keyword].filter(Boolean).join(" · ") }, theme),
		renderResult: (result, { expanded, isPartial }, theme, { isError }) =>
			resultText(result, expanded || isPartial, isError, theme),
	});

	const urlContext = new UrlContextTool(pi);
	pi.on("session_start", (_event, ctx) => urlContext.restore(ctx));
	pi.on("session_tree", (_event, ctx) => urlContext.restore(ctx));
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
	return { ...rest, content: [{ type: "text", text: bounded(text) }] };
}

function bounded(text: string): string {
	const cut = truncateHead(text);
	if (!cut.truncated) return text;
	// `truncateHead` keeps whole lines, so nothing of a first line over the bound. A character cut in two is left out.
	if (cut.firstLineExceedsLimit) {
		const start = Buffer.from(text)
			.subarray(0, DEFAULT_MAX_BYTES)
			.toString()
			.replace(/\uFFFD$/, "");
		return `${start}\n\n[Cut to the first ${DEFAULT_MAX_BYTES / 1024} KB.]`;
	}
	return `${cut.content}\n\n[Cut to the first ${cut.outputLines} of ${cut.totalLines} lines.]`;
}

/** `text` without what a terminal would act on: it comes from the model and from web pages. */
function printable(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: these are what is taken out.
	return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** How many sources an answer cites; for one that cites none, how many addresses were read and not. */
function foundLine(details: unknown): string {
	const { sources = [], retrieved = [], failed = [] } = (details ?? {}) as Record<string, unknown[] | undefined>;
	if (sources.length === 0 && retrieved.length + failed.length > 0)
		return `${retrieved.length} of ${retrieved.length + failed.length} URLs read`;
	return `${sources.length} source${sources.length === 1 ? "" : "s"}`;
}

function callLine(name: string, { query, urls }: { query?: string; urls?: string[] }, theme: Theme): Text {
	const count = urls?.length ?? 0;
	const more = count > 0 ? theme.fg("muted", ` + ${count} URL${count === 1 ? "" : "s"}`) : "";
	return new Text(
		`${theme.fg("toolTitle", theme.bold(name))} ${theme.fg("accent", printable(query || "…"))}${more}`,
		0,
		0,
	);
}

/** An answer folded is one line, what it rests on; an error is always whole. */
function resultText({ content, details }: Result, whole: boolean, isError: boolean, theme: Theme): Text {
	if (!whole && !isError) return new Text(theme.fg("muted", foundLine(details)), 0, 0);
	const text = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
	return new Text(theme.fg(isError ? "error" : "toolOutput", printable(text)), 0, 0);
}
