// Windows gives directory symbolic links only to accounts with that right; junctions need none. Pi Roam's test server
// and `pi-roam plugin check` link the plugin's folder, so their links become junctions in this process alone.

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

if (process.platform === "win32") {
	const { symlink } = fs.promises;
	fs.promises.symlink = (target, path, type) => symlink(target, path, type === "dir" ? "junction" : type);
	const { symlinkSync } = fs;
	fs.symlinkSync = (target, path, type) => symlinkSync(target, path, type === "dir" ? "junction" : type);
	syncBuiltinESMExports();
}
