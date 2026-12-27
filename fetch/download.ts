// 每一跳只连接本次检查过的公网 IP。Host 和 TLS 身份校验仍使用原站名，不带模型服务的请求头。
import { lookup } from "node:dns/promises";
import { get as getHttp, type IncomingMessage } from "node:http";
import { Agent, get as getHttps } from "node:https";
import { BlockList, isIP } from "node:net";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createUnzip } from "node:zlib";

const MAX_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const blocked = new BlockList();
const synthetic = new BlockList();
synthetic.addSubnet("198.18.0.0", 15);
for (const [address, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 3],
] as const)
	blocked.addSubnet(address, prefix);
// 只接受全局单播 IPv6，排除特殊用途、文档与 6to4 网段。
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
blocked.addSubnet("2001::", 23, "ipv6");
blocked.addSubnet("2001:db8::", 32, "ipv6");
blocked.addSubnet("2002::", 16, "ipv6");
blocked.addSubnet("3fff::", 20, "ipv6");

export class PageError extends Error {}

function isPublic(address: string): boolean {
	if (isIP(address) === 4) return !blocked.check(address);
	return isIP(address) === 6 && globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

const resolve = async (host: string) => (await lookup(host, { all: true, order: "ipv4first" })).map((r) => r.address);

async function addresses(host: string, signal: AbortSignal, lookupHost: typeof resolve): Promise<string[]> {
	if (isIP(host)) return [host];
	// 系统解析器不接收 AbortSignal。超时后不等 DNS，也不会在解析完成后发出请求。
	let stop: () => void;
	const end = new Promise<never>((_, reject) => {
		stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
	});
	try {
		return await Promise.race([lookupHost(host), end]);
	} finally {
		signal.removeEventListener("abort", stop!);
	}
}

// 代理只看到固定后的 IP。域名按 pi 的 undici 规则匹配，*. 前缀排除裸域。
export function bypassProxy(url: URL, noProxy: string): boolean {
	const port = url.protocol === "https:" ? /:443$/ : /:80$/;
	const host = url.hostname.toLowerCase().replace(/\.$/, "");
	for (const entry of noProxy.toLowerCase().split(/[\s,]+/)) {
		const rule = entry.replace(port, "");
		const suffix = rule.replace(/^\*?\./, "").replace(/\.$/, "");
		if (!suffix) continue;
		if (rule === "*" || (!rule.startsWith("*.") && host === suffix) || (!isIP(host) && host.endsWith(`.${suffix}`)))
			return true;
	}
	return false;
}

// 明文 HTTP 代理根据 Host 重建目的地址，无法同时保留原站名和固定的 IP。不能绕过已启用的代理。
function agentFor(url: URL): Agent | false {
	const env = process.env;
	const secure = url.protocol === "https:";
	const http = env.http_proxy || env.HTTP_PROXY;
	const proxy = secure ? env.https_proxy || env.HTTPS_PROXY || http : http;
	if (!proxy) return false;
	const noProxy = env.no_proxy || env.NO_PROXY || "";
	if (bypassProxy(url, noProxy)) return false;
	if (!secure) throw new PageError("Plain HTTP over a proxy cannot pin the destination. Use HTTPS.");
	if (!process.allowedNodeEnvironmentFlags.has("--use-env-proxy"))
		throw new PageError("This Node version lacks HTTPS proxy support. Use Node 22.21+ or 24.5+.");
	if (!/^https?:\/\//.test(proxy)) throw new PageError("Unsupported proxy. Use an HTTP(S) proxy.");
	// pi 的 httpProxy 在 Node 启动后才写入环境。显式传给每次请求，不改进程的全局 Agent。
	const options = { keepAlive: false, proxyEnv: { https_proxy: proxy, no_proxy: noProxy } };
	return new Agent(options);
}

const request = (url: URL, address: string, signal: AbortSignal): Promise<IncomingMessage> =>
	new Promise((accept, reject) => {
		const secure = url.protocol === "https:";
		const get = secure ? getHttps : getHttp;
		const req = get(
			{
				hostname: address,
				agent: agentFor(url),
				path: url.pathname + url.search,
				...(secure && !isIP(addressOf(url)) ? { servername: url.hostname } : {}),
				headers: {
					Host: url.host,
					"User-Agent": "pi-roam-web-search (web_fetch)",
					Accept: "text/html, application/xhtml+xml, text/plain, text/markdown, application/json;q=0.8",
					"Accept-Encoding": "gzip, deflate, br",
					Connection: "close",
				},
				signal,
			},
			accept,
		);
		req.on("error", reject);
	});

function addressOf(url: URL): string {
	return url.hostname.replace(/^\[|\]$/g, "");
}

async function contents(response: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let bytes = 0;
	const sink = new Writable({
		write(chunk: Buffer, _encoding, done) {
			bytes += chunk.length;
			if (bytes > MAX_BYTES) return done(new PageError("Page exceeds the 3 MiB download limit."));
			chunks.push(chunk);
			done();
		},
	});
	switch (response.headers["content-encoding"]?.toLowerCase()) {
		case undefined:
		case "identity":
			await pipeline(response, sink, { signal });
			break;
		case "br":
			await pipeline(response, createBrotliDecompress(), sink, { signal });
			break;
		case "gzip":
		case "deflate":
			await pipeline(response, createUnzip(), sink, { signal });
			break;
		default:
			throw new PageError("Unsupported HTTP compression.");
	}
	return Buffer.concat(chunks, bytes);
}

function decode(bytes: Buffer, type: string, html: boolean): string {
	const charset =
		/\bcharset\s*=\s*["']?([\w.-]+)/i.exec(type)?.[1] ??
		(html ? /<meta\b[^>]*?\bcharset\s*=\s*["']?([\w.-]+)/i.exec(bytes.toString("latin1", 0, 4096))?.[1] : undefined);
	try {
		return new TextDecoder(charset || "utf-8").decode(bytes);
	} catch {
		throw new PageError("Unsupported page character encoding.");
	}
}

export interface Page {
	url: string;
	text: string;
	html: boolean;
}

function checkPublic(ips: string[]) {
	if (ips.some((ip) => isIP(ip) === 4 && synthetic.check(ip)))
		throw new PageError("Non-public address in 198.18.0.0/15 blocked. Check local DNS or proxy fake-IP mode.");
	if (!ips.length || !ips.every(isPublic)) throw new PageError("Non-public destination blocked.");
}

export function pageUrl(input: string, base?: URL): URL {
	const url = URL.parse(input, base);
	if (!url || !["http:", "https:"].includes(url.protocol) || url.port || url.username || url.password)
		throw new PageError("Only public HTTP(S) URLs on standard ports without login credentials are allowed.");
	// 授权前先排除本机名和保留地址。域名只在确认后才交给本机 DNS。
	const host = addressOf(url);
	if (isIP(host)) checkPublic([host]);
	else if (!host.includes(".") || /(?:^|\.)(?:localhost|local|internal|home\.arpa)\.?$/i.test(host))
		throw new PageError("Only public hosts are allowed.");
	return url;
}

export async function publicAddress(url: URL, signal: AbortSignal, lookupHost = resolve): Promise<string> {
	signal.throwIfAborted();
	const ips = await addresses(addressOf(url), signal, lookupHost);
	checkPublic(ips);
	signal.throwIfAborted();
	return ips[0]!;
}

export async function download(
	input: string,
	signal: AbortSignal,
	send = request,
	lookupHost = resolve,
): Promise<Page> {
	let url = pageUrl(input);
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		signal.throwIfAborted();
		url.hash = "";
		const address = await publicAddress(url, signal, lookupHost);
		const response = await send(url, address, signal);
		try {
			const status = response.statusCode ?? 0;
			if (response.headers["cf-mitigated"] === "challenge")
				throw new PageError(`HTTP ${status}: Cloudflare verification required. No page text retrieved.`);
			if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
				url = pageUrl(response.headers.location, url);
				continue;
			}
			if (status !== 200) throw new PageError(`HTTP ${status}`);
			const type = response.headers["content-type"] ?? "";
			const mime = type.split(";")[0]!.trim().toLowerCase();
			const html = mime === "text/html" || mime === "application/xhtml+xml";
			if (!html && !mime.startsWith("text/") && !["application/json", "application/xml"].includes(mime))
				throw new PageError("Unsupported content type. Expected an HTML or text page.");
			const bytes = await contents(response, signal);
			return { url: url.href, text: decode(bytes, type, html), html };
		} finally {
			response.destroy();
		}
	}
	throw new PageError("Too many redirects.");
}
