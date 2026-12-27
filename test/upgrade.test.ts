import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, idOf, ThingsList, until, withTicks } from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { owner, type TestServer, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { WebToolsKind } from "../contract.ts";
import { webSearchPlugin } from "../plugin.ts";

const before = webSearchPlugin.thing("tools", toolSwitches(["web_search", "url_context"], "Provider web search"));

// 在 v1 上关闭搜索并写盘，在同一数据目录上加载 v2，读取旧值再单独打开网页工具。
it("migrates the stored v1 switches without enabling network access where search was off", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "search-upgrade-"));
	const folder = join(dataDir, "plugins", "pi-roam-web-search");
	await mkdir(folder, { recursive: true });
	const install = async (paths: string[]) => {
		for (const path of paths) await copyFile(new URL(`../${path}`, import.meta.url), join(folder, path));
	};
	await install(["plugin.ts", "plugin.json"]);
	await writeFile(
		join(folder, "contract.ts"),
		`
		import {toolSwitches} from "@earendil-works/pi-roam/v1/harness";
		import {webSearchPlugin} from "./plugin.ts";
		export const names=["web_search","url_context"];
		export const kind=webSearchPlugin.thing("tools",toolSwitches(names,"Provider web search"));`,
	);
	await writeFile(
		join(folder, "server.ts"),
		`
		import {defineFacet} from "@earendil-works/pi-roam/v1";
		import {switchesValue} from "@earendil-works/pi-roam/v1/harness";
		import {serveToolSwitches} from "@earendil-works/pi-roam/v1/server/harness";
		import {webSearchPlugin} from "./plugin.ts";
		import {kind,names} from "./contract.ts";
		const v=webSearchPlugin.thingValue(kind,"switches",switchesValue(names));
		export default defineFacet(host=>serveToolSwitches(host,kind,names,v));`,
	);
	let server: TestServer | undefined;
	try {
		const start = () => testServer({ dataDir, leaveOut: ["ssh"] }, context);
		server = await start();
		const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		const client = await server.client(await owner(server, context), context);
		const thing = await client.root(async (ctx) => {
			const things = await ctx.get(ThingsList, { workspace: pi, kind: before.name, from: "" });
			const { rows } = await until(things.list, (list) => list.rows.length > 0, within("seeded v1 switches", ctx));
			const thing = idOf(before, rows[0]!)!;
			const ref = await ctx.get(before.contract, { workspace: pi, thing });
			assert.deepEqual(await withTicks(ref, "edit")!.switchTool({ tool: "web_search", on: false }, ctx), [
				"web_search",
			]);
			return thing;
		}, context);
		await server.stop(context);
		await install(["contract.ts", "server.ts", "names.ts", "messages.ts"]);
		server = await start();
		const next = await server.client(await owner(server, context), context);
		await next.root(async (ctx) => {
			const ref = await ctx.get(WebToolsKind.contract, { workspace: pi, thing });
			const edit = withTicks(ref, "edit")!;
			assert.deepEqual(edit.disabled.value, ["web_search", "web_fetch"]);
			assert.deepEqual(await edit.switchTool({ tool: "web_fetch", on: true }, ctx), ["web_search"]);
		}, context);
		assert.deepEqual(server.errors, []);
	} finally {
		await server?.close(context);
		await rm(dataDir, { recursive: true, force: true });
	}
});
