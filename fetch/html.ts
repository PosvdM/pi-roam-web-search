import { PageError } from "./download.ts";
import { Parser } from "./parser.js";

const omit = new Set([
	"script",
	"style",
	"svg",
	"template",
	"noscript",
	"nav",
	"footer",
	"iframe",
	"canvas",
	"button",
	"select",
	"textarea",
]);
const blocks = new Set(["p", "article", "section", "main", "figure", "blockquote", "table", "ol", "ul", "dl", "hr"]);
const lines = new Set(["div", "dt", "dd", "header", "address", "summary", "figcaption", "details"]);

interface Frame {
	name: string;
	text: string;
	hidden?: boolean;
	pre?: boolean;
	href?: string;
	count: number;
}

function link(href: string | undefined, base: URL): URL | undefined {
	if (!href || href.startsWith("#")) return;
	const url = URL.parse(href, base);
	if (url && (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) return url;
	return;
}

function ticks(text: string, min: number): string {
	let n = min;
	for (const match of text.matchAll(/`+/g)) n = Math.max(n, match[0].length + 1);
	return "`".repeat(n);
}

function render(frame: Frame, parent: Frame, base: URL): string {
	const { name, text, href } = frame;
	if (parent.pre) {
		if (name === "br") return "\n";
		if (["div", "p", "li"].includes(name) && !text.endsWith("\n")) return `${text}\n`;
		return text;
	}
	const value = text.trim();
	switch (name) {
		case "br":
			return "\n";
		case "pre": {
			// 先用回车保存代码块里的换行，合并正文段落之间的空行后再还原。
			const fence = ticks(text, 3);
			return `\n\n${fence}\n${text.replace(/^\n|\n$/g, "").replaceAll("\n", "\r")}\n${fence}\n\n`;
		}
		case "code": {
			const fence = ticks(value, 1);
			return value ? `${fence}${value}${fence}` : text;
		}
		case "a": {
			const url = link(href, base);
			if (!url || !value) return text;
			const address = url.href.replaceAll("(", "%28").replaceAll(")", "%29");
			return `[${value}](${address})`;
		}
		case "li": {
			const marker = parent.name === "ol" ? `${++parent.count}.` : "-";
			return `\n${marker} ${value.replaceAll("\n", "\n  ")}\n`;
		}
		case "th":
		case "td":
			if (/[\r\n]/.test(value)) return `\n\n${value}\n\n`;
			parent.count++;
			return `| ${value.replaceAll("|", "\\|").replace(/\s+/g, " ")} `;
		case "tr": {
			if (/[\r\n]/.test(value)) return `\n\n${value}\n\n`;
			const rule = ++parent.count === 1 ? `\n${"| --- ".repeat(frame.count)}|` : "";
			return `\n${value} |${rule}`;
		}
	}
	if (!value) return blocks.has(name) || lines.has(name) ? "\n" : text;
	if (/^h[1-6]$/.test(name)) return `\n\n${"#".repeat(Number(name[1]))} ${value}\n\n`;
	if (blocks.has(name)) return `\n\n${value}\n\n`;
	if (lines.has(name)) return `\n${value}\n`;
	return text;
}

/** 只读静态 HTML。保留正文的段落、链接和代码，不执行脚本或下载子资源。 */
export function markdown(html: string, address: string): { title: string; text: string } {
	let base = new URL(address);
	const root: Frame = { name: "", text: "", count: 0 };
	const stack = [root];
	let title = "";
	let main = "";
	let work = 0;
	const parser = new Parser({
		onopentag(name, attrs) {
			if (stack.length > 160) throw new PageError("HTML is nested too deeply.");
			const parent = stack.at(-1)!;
			const hidden =
				parent.hidden ||
				omit.has(name) ||
				attrs.hidden !== undefined ||
				attrs["aria-hidden"] === "true" ||
				attrs.role === "navigation";
			if (name === "base" && !hidden) base = link(attrs.href, base) ?? base;
			stack.push({
				name,
				hidden,
				pre: parent.pre || name === "pre",
				href: attrs.href,
				text: name === "img" && attrs.alt ? attrs.alt : "",
				count: 0,
			});
		},
		ontext(text) {
			const frame = stack.at(-1)!;
			if (!frame.hidden) frame.text += frame.pre ? text : text.replace(/\s+/gu, " ");
		},
		onclosetag() {
			const frame = stack.pop()!;
			if (frame.hidden) return;
			if (frame.name === "title") {
				title ||= frame.text.trim();
				return;
			}
			const parent = stack.at(-1)!;
			const container = frame.name === "tr" ? (stack.findLast((item) => item.name === "table") ?? parent) : parent;
			const value = render(frame, container, base);
			// 限制嵌套列表、重复的长链接等造成的文本膨胀。
			work += value.length;
			if (work > 64 * 1024 * 1024) throw new PageError("HTML exceeds the processing limit.");
			if (parent.text.length + value.length > 4 * 1024 * 1024) throw new PageError("HTML expands to too much text.");
			if (frame.name === "main") main += value;
			parent.text += value;
		},
	});
	parser.end(html.replace(/\r\n?/g, "\n"));
	return {
		title,
		text: (main.trim() ? main : root.text)
			.replace(/\n(?:[ \t]*\n){2,}/g, "\n\n")
			.replaceAll("\r", "\n")
			.trim(),
	};
}
