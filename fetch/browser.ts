// 只调用宿主交给当前对话的 Chrome DevTools MCP。浏览器连接、登录和权限都留给宿主。
import { randomUUID } from "node:crypto";
import { type Page, PageError, pageUrl, publicAddress } from "./download.ts";
import { snapshotScript } from "./parser.js";

export type BrowserCall = (
	name: string,
	args: Record<string, string | number | boolean>,
	signal: AbortSignal,
) => Promise<unknown>;

type Mode = "browser" | "chrome";

function message(result: unknown): string {
	if (
		result &&
		typeof result === "object" &&
		"content" in result &&
		Array.isArray(result.content) &&
		!("isError" in result && result.isError)
	) {
		return result.content
			.filter((item) => item?.type === "text" && typeof item.text === "string")
			.map((item) => item.text)
			.join("\n");
	}
	return "";
}

// chrome-devtools-mcp 给每行的格式是「编号: 标题 (网址)」或「编号: 网址」。不把其他标签页带入结果。
function findTab(list: string, url: string, isolation?: string): number {
	const ids: number[] = [];
	for (const line of list.split(/\r?\n/)) {
		const match = /^(\d+): (.+)$/.exec(line);
		if (!match) continue;
		const entry = match[2]!;
		if (isolation) {
			if (!entry.endsWith(` isolatedContext=${isolation}`)) continue;
		} else {
			const label = entry.replace(/ \[selected\]$/, "");
			if (label !== url && !label.endsWith(` (${url})`)) continue;
		}
		const id = Number(match[1]);
		if (Number.isSafeInteger(id) && id > 0) ids.push(id);
	}
	if (ids.length !== 1)
		throw new PageError(
			isolation
				? "Cannot identify the new temporary tab."
				: "Open exactly one Chrome tab at the requested URL, including its fragment, and retry.",
		);
	return ids[0]!;
}

// 把网址作为字符串字面量传入。搜索词只在宿主里使用。
function snapshot(url: string, temporary: boolean): string {
	return `() => {${snapshotScript}\nreturn reader.snapshot(${JSON.stringify(url)}, ${temporary});}`;
}

function rendered(output: string, url: string, temporary: boolean): Page {
	const data = /```json\r?\n([^\r\n]+)\r?\n```/.exec(output)?.[1];
	const invalid = new PageError("Chrome returned no usable page snapshot. Check the MCP version and tab.");
	if (!data) throw invalid;
	let page: { html?: unknown; error?: unknown; address?: unknown; status?: unknown };
	try {
		page = JSON.parse(data);
	} catch {
		throw invalid;
	}
	switch (page?.error) {
		case "http":
			if (
				typeof page.status !== "number" ||
				!Number.isInteger(page.status) ||
				page.status < 400 ||
				page.status > 599
			)
				throw invalid;
			throw new PageError(`HTTP ${page.status}`);
		case "changed":
			if (temporary && typeof page.address === "string") {
				const target = pageUrl(page.address);
				const hint = (target.origin + target.pathname).slice(0, 300);
				throw new PageError(
					`The URL changed to ${hint} (query and fragment omitted). Check the address before retrying.`,
				);
			}
			throw new PageError("The URL changed. Check the final address before reading it.");
		case "verification":
			throw new PageError("Verification required. Ask the user to complete it in their browser.");
		case "loading":
			throw new PageError("The page is still loading or shows only a placeholder. No body retrieved.");
		case "limit":
			throw new PageError("The rendered page exceeds the processing limit.");
	}
	if (typeof page?.html !== "string") throw invalid;
	if (Buffer.byteLength(page.html) > 3 * 1024 * 1024) throw new PageError("Rendered HTML exceeds 3 MiB.");
	return { url, text: page.html, html: true };
}

export function browserLoader(mode: Mode, call: BrowserCall, check = publicAddress) {
	return async (input: string, signal: AbortSignal): Promise<Page> => {
		const url = pageUrl(input);
		await check(url, signal);
		const server = mode === "chrome" ? "chrome_mine" : "chrome_blank";
		const run = async (name: string, args: Parameters<BrowserCall>[1], within = signal) => {
			within.throwIfAborted();
			const text = message(await call(`mcp__${server}__${name}`, args, within).catch(() => undefined));
			if (!text)
				throw new PageError(
					`Chrome ${name} unavailable or failed. Check ${server.replace("_", "-")} MCP and access permissions.`,
				);
			return text;
		};
		const isolation = mode === "browser" ? `fetch-${randomUUID()}` : undefined;
		const list = isolation
			? await run("new_page", { url: url.href, isolatedContext: isolation, background: true, timeout: 15000 })
			: await run("list_pages", {});
		const pageId = findTab(list, url.href, isolation);
		try {
			const read = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
			const result = await run(
				"evaluate_script",
				{ pageId, function: snapshot(url.href, mode === "browser"), waitForStableDom: false },
				read,
			).catch((error) => {
				if (read.aborted) throw new PageError("Reading the rendered page timed out after 20 seconds.");
				throw error;
			});
			return rendered(result, url.href, mode === "browser");
		} finally {
			// 只关闭自己新建的临时页。异常退出或连接中断时，关闭可能失败。
			if (isolation) await run("close_page", { pageId }, AbortSignal.timeout(2000)).catch(() => {});
		}
	};
}
