// 两个宿主都启动这台本地 MCP 假服务。只响应测试网址，测试不连接人的浏览器。
import { createInterface } from "node:readline";

const url = "https://1.1.1.1/#story";
const tools = ["new_page", "list_pages", "evaluate_script", "close_page"].map((name) => ({
	name,
	description: name,
	inputSchema: { type: "object", additionalProperties: true },
}));
const reply = (text) => ({ content: [{ type: "text", text }] });
function call({ name, arguments: args }) {
	if (name === "list_pages") return reply(`## Pages\n2: Unrelated (https://private.example/)\n7: Story (${url})`);
	if (name === "new_page" && args.url === url)
		return reply(`## Pages\n7: Story (${url}) [selected] isolatedContext=${args.isolatedContext}`);
	if (name === "close_page" && args.pageId === 7) return reply("Closed");
	if (name === "evaluate_script" && args.pageId === 7 && args.function.includes(url)) {
		return reply('Script ran on page and returned:\n```json\n{"html":"<main><h1>Story</h1>浏览器正文</main>"}\n```');
	}
	return { ...reply("Bad arguments"), isError: true };
}
for await (const line of createInterface({ input: process.stdin })) {
	const { method, id, params } = JSON.parse(line);
	if (id === undefined) continue;
	const result =
		method === "initialize"
			? {
					protocolVersion: params.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: "fake-chrome", version: "1.0.0" },
				}
			: method === "tools/list"
				? { tools }
				: method === "tools/call"
					? call(params)
					: {};
	console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
