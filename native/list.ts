// 只用供应商返回的结构化结果。Gemini 的 groundingSupports.segment 是模型回答的一部分，不能当网页摘要。
import type { Answer } from "../answer.ts";
import { titleFromUrl } from "./results.ts";
import type { StreamResult } from "./types.ts";

function line(value: unknown): string {
	return typeof value === "string" ? value.replace(/[\s\p{Cc}]+/gu, " ").trim() : "";
}

export function resultList(result: StreamResult, model: string): Answer {
	const pages = new Map<string, { url: string; title: string; snippet: string }>();
	for (const row of result.searchResults ?? []) {
		if (typeof row.url !== "string") continue;
		const parsed = URL.parse(row.url);
		if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) continue;
		const url = parsed.href;
		// 仅用去掉跟踪参数的地址去重，展示时保留供应商给的网址。
		if (!/^#!?\//.test(parsed.hash)) parsed.hash = "";
		for (const name of [...parsed.searchParams.keys()]) if (/^utm_/i.test(name)) parsed.searchParams.delete(name);
		parsed.search = parsed.searchParams.toString();
		const key = parsed.href;
		const page = pages.get(key) ?? { url, title: "", snippet: "" };
		const title = line(row.title);
		if (title && title !== "Unknown" && (!page.title || page.title === titleFromUrl(url))) page.title = title;
		if (!page.snippet) {
			const snippet = line(row.snippet) || line(row.citedText);
			page.snippet = snippet.length > 600 ? `${snippet.slice(0, 599).toWellFormed()}…` : snippet;
		}
		pages.set(key, page);
	}
	const sources = [...pages.values()];
	const details = { model, sources, resultCount: sources.length, resultsOnly: true, grounded: sources.length > 0 };
	if (!sources.length)
		return {
			isError: true,
			text: "No structured web results returned by the provider. Retry without resultsOnly for its answer.",
			details,
		};
	const lines = sources.map(
		({ title, url, snippet }, i) =>
			`${i + 1}. ${title ? `${title} — ` : ""}${url}${snippet ? `\n   ${snippet}` : ""}`,
	);
	if (result.incomplete) lines.unshift(`Partial results (${result.incomplete}).`);
	return { text: lines.join("\n"), details };
}
