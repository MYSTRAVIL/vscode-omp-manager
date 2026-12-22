import assert = require("node:assert/strict");
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { mergeEnv } from "../src/config";
import { findKeyboardQuery, parseTitles, splitLocation, ternChatWidth } from "../src/tern";
import { checkAsset, olderVersion } from "../src/ternAssets";

test("window titles come from OSC 0 and 2 with either terminator, the last one wins", () => {
	const { titles, rest } = parseTitles("a\x1b]0;omp\x07b\x1b]2;π > Fix the build\x1b\\c\x1b]8;;https://x\x07");
	assert.deepEqual(titles, ["omp", "π > Fix the build"]);
	assert.equal(rest, "", "a hyperlink is no title and leaves nothing open");
});

test("a title cut off at the end of a chunk is completed by the next one", () => {
	const first = parseTitles("output\x1b]0;π > Lon");
	assert.deepEqual(first.titles, []);
	const second = parseTitles(`${first.rest}g title\x07more`);
	assert.deepEqual(second.titles, ["π > Long title"]);
	assert.equal(second.rest, "");
});

test("omp's kitty keyboard query is found once, also when a chunk ends inside it", () => {
	const whole = findKeyboardQuery("\x1b[?2004h\x1b[?u");
	assert.equal(whole.found, true);
	assert.equal(findKeyboardQuery(`${whole.rest}\x1b[c`).found, false, "answered already");
	const first = findKeyboardQuery("\x1b[?2004h\x1b[?");
	assert.equal(first.found, false);
	assert.equal(findKeyboardQuery(`${first.rest}u\x1b[c`).found, true);
});

test("every omp.tern.chatWidth choice reaches Tern as is, and anything else is Tern's reading column", () => {
	const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"));
	const sections: { properties: Record<string, { enum?: unknown[]; default?: unknown }> }[] = manifest.contributes.configuration;
	const setting = sections.map((s) => s.properties["omp.tern.chatWidth"]).find(Boolean);
	assert.deepEqual(setting?.enum?.map(ternChatWidth), setting?.enum, "Tern's embed takes only reading and full");
	assert.equal(ternChatWidth(setting?.default), "reading");
	assert.equal(ternChatWidth("wide"), "reading", "a hand-edited value Tern does not know");
	assert.equal(ternChatWidth(undefined), "reading");
});

test("tool locations keep Windows drive letters and lose their line and column", () => {
	assert.deepEqual(splitLocation("C:\\work\\src\\a.ts:12:3"), { file: "C:\\work\\src\\a.ts", line: 12, column: 3 });
	assert.deepEqual(splitLocation("/home/me/a.ts:7"), { file: "/home/me/a.ts", line: 7, column: undefined });
	assert.deepEqual(splitLocation("C:\\work"), { file: "C:\\work" });
	assert.deepEqual(splitLocation("src/a.ts"), { file: "src/a.ts" });
});

test("only older Tern versions count as older, so two omp-manager versions do not delete each other's renderer", () => {
	assert.equal(olderVersion("0.9.59", "0.9.60"), true);
	assert.equal(olderVersion("0.9.9", "0.9.60"), true, "numbers, not text");
	assert.equal(olderVersion("1.0.0", "0.9.60"), false, "a newer window's version stays");
	assert.equal(olderVersion("0.9.60", "0.9.60"), false);
	assert.equal(olderVersion("notes", "0.9.60"), false, "anything else stays");
});

test("on Windows a Tern session's PATH from omp.env replaces the inherited Path, as in a VS Code terminal", { skip: process.platform !== "win32" }, () => {
	const env = mergeEnv({ Path: "C:\\Windows", ComSpec: "cmd.exe", GONE: undefined }, { TERM_PROGRAM: "tern" }, { PATH: "C:\\tools;C:\\Windows" });
	assert.deepEqual(env, { Path: "C:\\tools;C:\\Windows", ComSpec: "cmd.exe", TERM_PROGRAM: "tern" });
});

test("an asset counts only when its size and SHA-256 match: missing, cut short and altered files are fetched again", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tern-assets-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const body = Buffer.from("tern renderer bytes");
	const asset = { name: "a.wasm", size: body.length, sha256: crypto.createHash("sha256").update(body).digest("hex") };
	const file = path.join(dir, asset.name);
	assert.equal(await checkAsset(file, asset), "missing");
	fs.writeFileSync(file, body.subarray(0, 5));
	assert.equal(await checkAsset(file, asset), "corrupt", "a partial download");
	fs.writeFileSync(file, Buffer.from(body).fill(0x41, 0, 1));
	assert.equal(await checkAsset(file, asset), "corrupt", "same size, other bytes");
	fs.writeFileSync(file, body);
	assert.equal(await checkAsset(file, asset), "ok");
});
