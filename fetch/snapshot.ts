// 在指定标签页里执行。只保留正文需要的标签和属性，不复制整个 DOM、表单值或浏览器存储。
export async function snapshot(expected: string) {
	if (location.href !== expected) return { error: "changed" };
	const visible = (el: Element) => {
		const s = getComputedStyle(el);
		return (
			!el.hasAttribute("hidden") &&
			el.getAttribute("aria-hidden") !== "true" &&
			s.display !== "none" &&
			s.visibility !== "hidden" &&
			s.opacity !== "0" &&
			s.contentVisibility !== "hidden"
		);
	};
	const root = () => document.querySelector<HTMLElement>('main, [role="main"]') || document.body;
	const loading = () => {
		const el = root();
		if (!el || document.readyState === "loading" || el.getAttribute("aria-busy") === "true") return true;
		const t = el.innerText.trim();
		return (
			!t ||
			(t.length < 1500 &&
				(/(?:^|\n)\s*(?:正在加载[^\n]{0,60}|加载中|loading(?:\s[^\n]{0,50})?)[.…。\s]*(?:$|\n)/i.test(t) ||
					Array.from(el.querySelectorAll('[aria-busy="true"],.skeleton,[role="progressbar"]')).some(
						(e) => visible(e) && e.getClientRects().length,
					)))
		);
	};
	for (let n = 0; n < 6 && loading(); n++) await new Promise((r) => setTimeout(r, 400));
	if (location.href !== expected) return { error: "changed" };
	if (
		/^(just a moment|请稍候|请稍等)[. …]*$/i.test(document.title) ||
		document.querySelector('#challenge-running, #challenge-form[action*="__cf_chl"]')
	)
		return { error: "verification" };
	if (loading()) return { error: "loading" };
	const tags = new Set(
		"main article section figure figcaption blockquote p ol ul li dl dt dd h1 h2 h3 h4 h5 h6 div address header summary details br hr pre code table thead tbody tfoot tr th td a".split(
			" ",
		),
	);
	const skip = new Set(
		"script style noscript template nav footer iframe canvas svg button input textarea select object embed".split(
			" ",
		),
	);
	const escaped = (s: string) =>
		s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
	const max = 3 * 1024 * 1024;
	let html = `<title>${escaped(document.title.slice(0, 300))}</title>`;
	let nodes = 0;
	const walk = (el: Node, depth: number): void => {
		if (++nodes > 120000 || depth > 150 || html.length > max) throw Error();
		if (el instanceof Text) {
			html += escaped(el.data);
			return;
		}
		if (
			!(el instanceof HTMLElement) ||
			skip.has(el.localName) ||
			el.isContentEditable ||
			el.getAttribute("role") === "navigation" ||
			!visible(el)
		)
			return;
		const tag = el.localName;
		const link =
			el instanceof HTMLAnchorElement &&
			/^https?:/.test(el.href) &&
			el.getAttribute("href") &&
			!el.getAttribute("href")!.startsWith("#")
				? ` href="${escaped(el.href)}"`
				: "";
		if (tags.has(tag)) html += `<${tag}${link}>`;
		for (const child of el.childNodes) {
			if (
				el instanceof HTMLDetailsElement &&
				!el.open &&
				!(child instanceof HTMLElement && child.localName === "summary")
			)
				continue;
			walk(child, depth + 1);
		}
		if (tags.has(tag) && tag !== "br" && tag !== "hr") html += `</${tag}>`;
	};
	try {
		walk(document.body, 0);
	} catch {
		return { error: "limit" };
	}
	if (html.length > max) return { error: "limit" };
	return { html };
}
