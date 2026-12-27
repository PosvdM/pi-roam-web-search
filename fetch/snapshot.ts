// 在指定标签页里执行。只保留正文需要的标签和属性，不复制整个 DOM、表单值或浏览器存储。
export async function snapshot(expected: string, temporary: boolean) {
	const moved = () =>
		temporary ? { error: "changed", address: location.origin + location.pathname } : { error: "changed" };
	if (location.href !== expected) return moved();
	const visible = (el: Element) => {
		const s = getComputedStyle(el);
		return (
			!el.hasAttribute("hidden") &&
			// 临时页的渐显动画和弹窗常让已排版的正文暂时透明或只对读屏器隐藏。
			(temporary || (el.getAttribute("aria-hidden") !== "true" && s.opacity !== "0")) &&
			s.display !== "none" &&
			s.visibility !== "hidden" &&
			s.contentVisibility !== "hidden"
		);
	};
	const root = () => document.querySelector<HTMLElement>('main, [role="main"]') || document.body;
	const loading = (waitForProgress: boolean) => {
		const el = root();
		if (!el || document.readyState === "loading" || el.getAttribute("aria-busy") === "true") return true;
		const t = el.innerText.trim();
		return (
			!t ||
			(t.length < 1500 &&
				(/(?:^|\n)\s*(?:正在加载|加载中|loading)(?:[^\n]{0,60}(?:…+|\.{3,}|。{3,}))?\s*(?:$|\n)/i.test(t) ||
					Array.from(
						el.querySelectorAll(
							waitForProgress
								? '[aria-busy="true"],.skeleton,[role="progressbar"]'
								: '[aria-busy="true"],.skeleton',
						),
					).some((e) => visible(e) && e.getClientRects().length)))
		);
	};
	for (let n = 0; n < 6 && loading(true); n++) await new Promise((r) => setTimeout(r, 400));
	if (location.href !== expected) return moved();
	if (
		/^(just a moment|请稍候|请稍等)[. …]*$/i.test(document.title) ||
		document.querySelector('#challenge-running, #challenge-form[action*="__cf_chl"]')
	)
		return { error: "verification" };
	// 已打开的单页应用可能在首次导航后切过路由，不能用首次响应判断当前内容。
	if (temporary) {
		const nav = globalThis.performance?.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
		if (nav && nav.responseStatus >= 400) return { error: "http", status: nav.responseStatus };
	}
	if (loading(false)) return { error: "loading" };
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
