import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import * as vscode from "vscode";
import { normPath } from "../src/config";
import { SessionIndex } from "../src/sessions";
import { workspaceSessions } from "../src/views";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-views-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function writeSession(id: string, prompt: string, title = ""): string {
	const file = path.join(tmp, "bucket", `${id}.jsonl`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const lines = [
		{ type: "title", v: 1, title },
		{ type: "session", id, cwd: tmp, timestamp: "2026-12-09T01:00:00.000Z" },
		{ type: "message", message: { role: "user", content: [{ type: "text", text: prompt }] } },
	];
	fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	return file;
}

test("workspaceSessions leaves out sessions whose first prompt matches hidePrompts, unless they are open", async () => {
	// Renamed: the match goes by the first prompt, not the title the list shows.
	writeSession("link", "RELAY CONTEXT: you are link 3,\n started 02:10.", "Renamed link");
	const openLink = writeSession("open-link", "RELAY CONTEXT: you are link 4, started 02:40.");
	writeSession("mine", "fix the parser for RELAY CONTEXT: you are link 1");
	const settings: Record<string, unknown> = { "sessions.hidePrompts": ["(unclosed", "^RELAY CONTEXT: you are link \\d+"] };
	Object.assign(vscode.workspace, {
		getConfiguration: () => ({ get: <V>(key: string, fallback?: V) => (key in settings ? settings[key] : fallback) }),
	});
	const index = new SessionIndex({ root: tmp });
	try {
		await index.ensure();
		const open = new Map([[normPath(openLink), {}]]);
		assert.deepEqual(workspaceSessions(index, open).map((s) => s.id).sort(), ["mine", "open-link"]);
		settings["sessions.hidePrompts"] = [];
		assert.deepEqual(workspaceSessions(index, new Map()).map((s) => s.id).sort(), ["link", "mine", "open-link"]);
	} finally {
		index.dispose();
	}
});
