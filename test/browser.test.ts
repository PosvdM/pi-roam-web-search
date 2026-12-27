import assert from "node:assert/strict";
import { it } from "node:test";
import { runInNewContext } from "node:vm";
import { type BrowserCall, browserLoader } from "../fetch/browser.ts";
import { browserUrl, fetchPages, readPages } from "../fetch/read.ts";

const url = "https://1.1.1.1/#story";
const signal = new AbortController().signal;
const reply = (text: string) => ({ content: [{ type: "text", text }] });
const tab = `5: Story (${url}) [selected]`;
const result = (value: unknown) =>
	reply(`Script ran on page and returned:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``);

it("refuses a batch, a private destination or no MCP without falling back to the other browser", async () => {
	assert.equal(browserUrl({ mode: "chrome", urls: ["https://192.168.1.2/"] }), undefined);
	assert.equal(browserUrl({ mode: "chrome", urls: [url], keyword: " " }), undefined);
	const calls: string[] = [];
	const call: BrowserCall = async (name) => {
		calls.push(name);
		throw new Error("private connection details");
	};
	for (const urls of [[url, url], ["http://localhost/"], ["file:///secret"], ["https://me:pw@example.org/"]]) {
		assert.equal((await fetchPages({ mode: "browser", urls }, signal, call)).isError, true);
	}
	assert.deepEqual(calls, []);
	const failed = await fetchPages({ mode: "browser", urls: [url] }, signal, call);
	assert.deepEqual(calls, ["mcp__chrome_blank__new_page"]);
	assert.match(failed.text, /chrome-blank/);
	assert.doesNotMatch(failed.text, /private connection/);
});

it("reads only the requested existing URL and rejects duplicates, fragment mismatches and a tab that moved", async () => {
	for (const list of [tab.replace("#story", "#other"), `${tab}\n6: ${url}`]) {
		let count = 0;
		await assert.rejects(
			browserLoader("chrome", async () => {
				count++;
				return reply(list);
			})(url, signal),
			/exactly one/,
		);
		assert.equal(count, 1);
	}
	const calls: string[] = [];
	const load = browserLoader("chrome", async (name, args) => {
		calls.push(name);
		if (name.endsWith("list_pages")) return reply(tab);
		assert.equal(args.pageId, 5);
		const view = await runInNewContext(`(${args.function})()`, { location: { href: `${url}/elsewhere` } });
		return result(view);
	});
	await assert.rejects(load(url, signal), /URL changed/);
	assert.deepEqual(calls, ["mcp__chrome_mine__list_pages", "mcp__chrome_mine__evaluate_script"]);
});

// 在最小的 DOM 里运行随包分发的脚本。标签页只给正文，不接收关键词。
class Text {
	data: string;
	constructor(data: string) {
		this.data = data;
	}
}
class Element {
	localName: string;
	childNodes: (Element | Text)[];
	constructor(tag: string, ...children: (Element | Text)[]) {
		this.localName = tag;
		this.childNodes = children;
	}
	hasAttribute() {
		return false;
	}
	getAttribute() {
		return null;
	}
}

it("converts the rendered body, omits form values and detects a persistent loading message", async () => {
	for (const scenario of ["placeholder", "normal", "http", "redirect"]) {
		const body = Object.assign(
			new Element(
				"main",
				new Element("h1", new Text("标题")),
				new Text("甲乙丙"),
				new Element("textarea", new Text("secret")),
			),
			{
				innerText: scenario === "placeholder" ? "远航星\n正在加载完整数值与档案内容…" : "Loading data\n甲乙丙",
				getAttribute: (name: string) => (name === "aria-hidden" ? "true" : null),
				querySelectorAll: () => [],
			},
		);
		const closed: number[] = [];
		const load = browserLoader("browser", async (name, args) => {
			if (name.endsWith("new_page"))
				return reply(`2: Other (https://other.example)\n${tab} isolatedContext=${args.isolatedContext}`);
			if (name.endsWith("close_page")) {
				closed.push(Number(args.pageId));
				return reply("Closed");
			}
			assert.equal(args.pageId, 5);
			assert.doesNotMatch(String(args.function), /甲乙/);
			const view = await runInNewContext(`(${args.function})()`, {
				location: new URL(scenario === "redirect" ? "https://site.example/path?secret=1#other" : url),
				performance: { getEntriesByType: () => [{ responseStatus: scenario === "http" ? 404 : 200 }] },
				document: { body, title: "页面", querySelector: () => null },
				getComputedStyle: () => ({ opacity: "0" }),
				Text,
				HTMLElement: Element,
				HTMLAnchorElement: class {},
				HTMLDetailsElement: class {},
				setTimeout: (run: () => void) => run(),
			});
			return result(view);
		});
		const answer = await readPages({ mode: "browser", urls: [url], keyword: "甲乙" }, signal, load);
		assert.deepEqual(closed, [5]);
		if (scenario === "normal") assert.match(answer.text, /Match at .*# 标题\s+甲乙丙/s);
		else {
			assert.equal(answer.isError, true);
			assert.match(
				answer.text,
				scenario === "http"
					? /HTTP 404/
					: scenario === "redirect"
						? /changed to https:\/\/site\.example\/path /
						: /still loading/,
			);
		}
		assert.doesNotMatch(answer.text, /secret|other\.example/);
	}
});
