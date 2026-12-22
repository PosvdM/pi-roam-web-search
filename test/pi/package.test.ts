// The package is both a pi extension and a Pi Roam plugin, and either host installs it without the other.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
const manifest = read("package.json");

/** The packages `entries` load when they run, over the package's own files; Node's own modules aside. */
function loads(entries: readonly string[]): string[] {
	const seen = new Set<string>();
	const packages = new Set<string>();
	const visit = (file: string): void => {
		if (seen.has(file)) return;
		seen.add(file);
		const source = readFileSync(file, "utf8");
		for (const [, clause, from] of source.matchAll(/^(?:import|export)\s+([^"';]*?from\s+)?"([^"]+)"/gm)) {
			if (clause?.startsWith("type ")) continue;
			if (from!.startsWith(".")) visit(resolve(dirname(file), from!));
			else if (!from!.startsWith("node:")) packages.add(from!);
		}
	};
	for (const entry of entries) visit(join(root, entry));
	return [...packages].sort();
}

it("has one version", () => {
	assert.equal(read("plugin.json").version, manifest.version);
});

it("loads only what pi gives in pi", () => {
	assert.deepEqual(manifest.pi.extensions, ["./pi/index.ts"]);
	assert.deepEqual(loads(["pi/index.ts"]), [
		"@earendil-works/pi-ai",
		"@earendil-works/pi-coding-agent",
		"@earendil-works/pi-tui",
		"typebox",
	]);
});

it("loads only what Pi Roam gives in Pi Roam", () => {
	const packages = loads(["contract.ts", "server.ts", "web.tsx", "worker.ts"]);
	assert.ok(packages.length > 0);
	assert.deepEqual(
		packages.filter((name) => !name.startsWith("@earendil-works/pi-roam/v1")),
		[],
	);
});

it("asks for neither host", () => {
	assert.equal(manifest.dependencies, undefined);
	for (const name of Object.keys(manifest.peerDependencies))
		assert.deepEqual(manifest.peerDependenciesMeta[name], { optional: true });
});
