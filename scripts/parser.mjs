// Roam 可以直接加载解压的插件，包内要带上解析器及其 HTML 实体表。
import { readFileSync } from "node:fs";
import { build } from "esbuild";

const notices = ["htmlparser2", "entities"].map(
	(name) => `/*! ${name}\n${readFileSync(`node_modules/${name}/LICENSE`, "utf8")}\n*/`,
);
// 浏览器端代码单独编译，防止宿主的 TS 加载器给它添加标签页里没有的运行时依赖。
const script = await build({
	entryPoints: ["fetch/snapshot.ts"],
	write: false,
	bundle: true,
	platform: "browser",
	target: "es2022",
	format: "iife",
	globalName: "reader",
	minify: true,
});
await build({
	stdin: {
		contents: `export { Parser } from "htmlparser2"; export const snapshotScript=${JSON.stringify(script.outputFiles[0].text)};`,
		resolveDir: process.cwd(),
	},
	bundle: true,
	format: "esm",
	platform: "node",
	minify: true,
	banner: { js: notices.join("\n") },
	outfile: "fetch/parser.js",
});
