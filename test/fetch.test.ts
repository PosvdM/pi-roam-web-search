import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { it } from "node:test";
import { gzipSync } from "node:zlib";
import { bypassProxy, download, PageError } from "../fetch/download.ts";
import { markdown } from "../fetch/html.ts";
import { readPages } from "../fetch/read.ts";

const url = "https://public.example/a/b";
const signal = new AbortController().signal;
const resolve = async () => ["93.184.216.34"];
const reply = (statusCode: number, headers: Record<string, string>, bytes = Buffer.alloc(0)) =>
	Object.assign(Readable.from([bytes]), { statusCode, headers }) as unknown as IncomingMessage;
const plain = (text: string) => async (url: string) => ({ url, text, html: false });

it("rejects non-web URLs, credentials, special address ranges and mixed DNS before sending anything", async () => {
	let sent = 0;
	for (const input of [
		url,
		"file:///a",
		"https://user:pass@public.example",
		"http://localhost/",
		"http://0x7f000001/",
		"http://10.1.0.1",
		"https://169.254.169.254/",
		"http://[::1]/",
		"http://[::ffff:c0a8:1]/",
		"http://[fc00::1]/",
		"http://[2002:7f00:1::]/",
		"https://public.example:8443",
	]) {
		await assert.rejects(
			download(
				input,
				signal,
				async () => {
					sent++;
					return reply(403, {});
				},
				async () => [...(await resolve()), "127.0.0.1"],
			),
			/public/,
		);
	}
	assert.equal(sent, 0);
});

it("pins checked addresses, rechecks redirects and stops redirect loops", async () => {
	const targets: string[] = [];
	const read = () =>
		download(
			url,
			signal,
			async (target, address) => {
				assert.equal(address, "93.184.216.34");
				targets.push(target.href);
				return reply(302, { location: targets.length === 1 ? "../next" : "http://192.168.1.1" });
			},
			resolve,
		);
	await assert.rejects(read(), /Non-public/);
	assert.deepEqual(targets, [url, "https://public.example/next"]);
	await assert.rejects(
		download(url, signal, async () => reply(307, { location: "/again" }), resolve),
		/Too many redirects/,
	);
});

it("decodes compressed text in the page's charset and enforces the limit after decompression", async () => {
	const read = (bytes: Buffer) =>
		download(
			url,
			signal,
			async () =>
				reply(200, { "content-type": "text/html; charset=gbk", "content-encoding": "gzip" }, gzipSync(bytes)),
			resolve,
		);
	assert.equal((await read(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]))).text, "中文");
	await assert.rejects(read(Buffer.alloc(3 * 1024 * 1024 + 1)), /3 MiB/);
	await assert.rejects(
		download(url, signal, async () => reply(200, { "content-type": "image/png" }), resolve),
		/content type/,
	);
});

it("distinguishes declared verification pages from an ordinary 403, even on HTTP 200", async () => {
	for (const status of [200, 403])
		await assert.rejects(
			download(url, signal, async () => reply(status, { "cf-mitigated": "challenge" }), resolve),
			/verification required/,
		);
	await assert.rejects(
		download(url, signal, async () => reply(403, {}), resolve),
		{ message: "HTTP 403" },
	);
});

it("cancels a pending lookup instead of connecting later or reporting a page failure", async () => {
	const abort = new AbortController();
	const pending = readPages({ urls: [url] }, abort.signal, (addr, signal) =>
		download(addr, signal, undefined, () => new Promise(() => {})),
	);
	abort.abort(new Error("cancel test"));
	await assert.rejects(pending, /cancel test/);
});

it("extracts static Markdown with headings, relative links, lists, tables, code and HTML entities", () => {
	const page = markdown(
		`<head><title>Title &amp; Co</title><base href="/docs/"></head>
	<body>discard<main><h2>Title</h2><script>bad()</script><style>bad</style><nav>bad</nav><div hidden>bad</div>
	<a href="./ok">link</a><a href="javascript:bad()">text</a><ol><li>one<li>two</ol>
	<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>
	<pre><code>x &lt; y\n\n\n  z</code></pre><p>你好&#x1f44b;</p></main>discard</body>`,
		url,
	);
	assert.equal(page.title, "Title & Co");
	assert.doesNotMatch(page.text, /bad|discard/);
	assert.match(page.text, /^## Title/);
	assert.ok(page.text.includes("[link](https://public.example/docs/ok)text"));
	assert.match(page.text, /1\. one\s+2\. two/);
	assert.ok(page.text.includes("| a | b |\n| --- | --- |\n| 1 | 2 |"));
	assert.ok(page.text.includes("```\nx < y\n\n\n  z\n```"));
	assert.ok(page.text.endsWith("你好👋"));
	assert.match(markdown("<article>one</article><article>two</article>", url).text, /one\s+two/);
});

it("pages by Unicode character, matches literally from offset and distinguishes missing text", async () => {
	const urls = [url];
	const load = plain("甲👋.Ab乙.ab丙");
	const part = await readPages({ urls, limit: 2 }, signal, load);
	assert.match(part.text, /offset=3 without keyword\.\n甲👋$/);
	assert.match((await readPages({ urls, offset: 3 }, signal, load)).text, /\.Ab乙\.ab丙$/);
	assert.match(
		(await readPages({ urls, keyword: ".AB", offset: 4, limit: 5 }, signal, load)).text,
		/Match at 7\..*\n乙\.ab丙$/,
	);
	assert.match((await readPages({ urls, keyword: ".*" }, signal, load)).text, /No match/);
	assert.equal((await readPages({ urls, offset: 11 }, signal, load)).isError, true);
	assert.equal(
		(await readPages({ urls }, signal, async () => ({ url, text: "<script>bad</script>", html: true }))).isError,
		true,
	);
});

it("keeps every page within both hosts' output limits, including matches after many newlines", async () => {
	const urls = Array.from({ length: 5 }, (_, n) => url + n);
	for (const text of ["👋".repeat(11000), `${"\n".repeat(9000)}abc${"\n".repeat(9000)}`]) {
		const result = await readPages(
			{ urls, limit: 10000, keyword: text.startsWith("\n") ? "abc" : undefined },
			signal,
			plain(text),
		);
		assert.ok(Buffer.byteLength(result.text) < 50 * 1024);
		assert.ok(result.text.split("\n").length < 2000);
		assert.equal(result.text.match(/Truncated\./g)?.length, 5);
		if (text.includes("abc")) assert.equal(result.text.match(/abc/g)?.length, 5);
	}
});

it("keeps a success alongside failures without leaking transport errors", async () => {
	const urls = [url, `${url}/1`, `${url}/2`];
	const result = await readPages({ urls }, signal, async (addr) => {
		if (addr === url) return { url, text: "content", html: false };
		if (addr.endsWith("1")) throw new PageError("HTTP 403");
		throw new Error("private transport credentials");
	});
	assert.notEqual(result.isError, true);
	assert.match(result.text, /\[1\] OK.*\n.*\ncontent\n\n\[2\] Failed: HTTP 403\n\n\[3\] Failed/);
	assert.doesNotMatch(JSON.stringify(result), /credentials/);
});

it("keeps code lines in highlighters and table layouts and handles an implicit head close", () => {
	const code = "<pre><code><div>if a:</div><div>  b()</div></code></pre>";
	for (const markup of [code, `<table><tr><td>${code}</td></tr></table>`]) {
		const text = markdown(markup, url).text;
		assert.ok(text.includes("```\nif a:\n  b()\n```"), text);
	}
	assert.match(markdown("<head><title>x</title><h1>Heading</h1><p>text", url).text, /# Heading\s+text/);
});

it("reports fake-IP answers without connecting", async () => {
	await assert.rejects(
		download(url, signal, undefined, async () => ["198.18.2.42"]),
		/fake-IP/,
	);
});

it("uses proxies configured after startup, or fails closed when unavailable", async () => {
	const vars = ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "no_proxy", "NO_PROXY"];
	const saved = vars.map((k) => process.env[k]);
	const proxy = createServer();
	const connections: string[] = [];
	proxy.on("connect", (request, socket) => {
		connections.push(request.url!);
		socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
	});
	try {
		proxy.listen(0, "127.0.0.1");
		await once(proxy, "listening");
		const addr = proxy.address();
		assert.ok(addr && typeof addr !== "string");
		for (const k of vars) delete process.env[k];
		process.env.HTTP_PROXY = `http://127.0.0.1:${addr.port}`;
		await assert.rejects(download("http://public.example/a", signal, undefined, resolve), /Plain HTTP/);
		if (process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) {
			await assert.rejects(download(url, AbortSignal.timeout(3000), undefined, resolve));
			assert.deepEqual(connections, ["93.184.216.34:443"]);
		} else await assert.rejects(download(url, signal, undefined, resolve), /lacks HTTPS proxy/);
	} finally {
		proxy.close();
		for (const [i, k] of vars.entries()) {
			if (saved[i] === undefined) delete process.env[k];
			else process.env[k] = saved[i];
		}
	}
});

it("matches NO_PROXY on domain boundaries before pinning the IP", () => {
	const host = new URL("https://docs.example.com/");
	assert.equal(bypassProxy(host, "example.com:443"), true);
	assert.equal(bypassProxy(host, "example.com:80"), false);
	assert.equal(bypassProxy(host, "*.docs.example.com"), false);
	assert.equal(bypassProxy(host, "ample.com"), false);
	assert.equal(bypassProxy(host, "a.example,*.example.com"), true);
});
