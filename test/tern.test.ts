import assert = require("node:assert/strict");
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { mergeEnv } from "../src/config";
import { drawsWithoutGpu, findGpuProcess, parsePs } from "../src/gpuProcess";
import * as vscode from "vscode";
import { findQuery, parseTitles, pasteLineBreaks, splitLocation, ternChat, TernHost } from "../src/tern";
import { checkAsset, olderVersion, removeOldVersions, TERN_HELLO, TERN_VERSION } from "../src/ternAssets";
import { TerminalModes } from "../src/ternModes";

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

test("a query of omp is found once, also when a chunk ends inside it", () => {
	const find = (text: string) => findQuery(text, "\x1b[?u");
	const whole = find("\x1b[?2004h\x1b[?u");
	assert.equal(whole.found, true);
	assert.equal(find(`${whole.rest}\x1b[c`).found, false, "answered already");
	const first = find("\x1b[?2004h\x1b[?");
	assert.equal(first.found, false);
	assert.equal(find(`${first.rest}u\x1b[c`).found, true);
});

test("focus reporting follows omp's last request, also in a list of modes or cut off by a chunk", () => {
	const focus = (...chunks: string[]) => {
		const modes = new TerminalModes();
		return chunks.map((c) => modes.track(c).get(1004)).at(-1);
	};
	assert.equal(focus("\x1b[c\x1b[?1004h\x1b[?9001h"), true);
	assert.equal(focus("\x1b[?1004h text \x1b[?1002;1004l"), false, "the last one counts");
	assert.equal(focus("\x1b[?1004h", "\x1b[?2004h\x1b[?10040h"), undefined, "other modes leave it as it is");
	for (const cut of [1, 2, 3, 5, 7]) {
		const on = "\x1b[?1004h";
		assert.equal(focus(`text${on.slice(0, cut)}`), undefined);
		assert.equal(focus(`text${on.slice(0, cut)}`, `${on.slice(cut)}more`), true, `cut after ${cut}`);
	}
});

test("a page loaded later gets the modes omp has on now, so Shift+Enter stays a chord of its own", () => {
	const replayAfter = (...chunks: string[]) => {
		const modes = new TerminalModes();
		for (const c of chunks) modes.track(c);
		return modes.replay();
	};
	assert.equal(replayAfter("plain text"), "");
	assert.equal(replayAfter("\x1b[?2004h\x1b[?u\x1b[>1u\x1b[?1004h"), "\x1b[>1u\x1b[?2004h\x1b[?1004h", "the query is no mode");
	assert.equal(replayAfter("\x1b[>1u\x1b[?2004h\x1b[>", "5u\x1b[<u\x1b[?2004l"), "\x1b[>1u\x1b[?2004l", "a chunk ends inside a push; the pop takes only that");
	assert.equal(replayAfter("\x1b[>1u\x1b[<9u\x1b[=5;1u\x1b[=2;2u\x1b[=1;3u"), "\x1b[=6;1u", "set, add and remove on the lowest entry, which no pop takes");
	assert.equal(replayAfter("\x1b[>1u\x1b[?1049h\x1b[>5u"), "\x1b[>1u\x1b[?1049h\x1b[>5u", "each screen has its own flags");
	assert.equal(replayAfter("\x1b[>1u\x1b[?1049h\x1b[>5u\x1b[<u\x1b[?1049l"), "\x1b[>1u");
	assert.equal(replayAfter("\x1b[?2026h\x1b[?25l"), "\x1b[?25l", "synchronized output would hold the new page back");
});

test("only the graphics process of this VS Code is found, also below a zygote, and never an omp that names it", () => {
	const list = parsePs(
		[
			"  100     1 /usr/share/code/code",
			"  110   100 /usr/share/code/code --type=zygote",
			"  120   110 /usr/share/code/code --type=gpu-process --crashpad-handler-pid=9",
			"  130   100 omp --resume x why does --type=gpu-process die",
			"  200     1 /Applications/Visual Studio Code.app/Contents/MacOS/Electron",
			"  210   200 /Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (GPU).app/Contents/MacOS/Code Helper (GPU) --type=gpu-process",
		].join("\n"),
	);
	assert.equal(findGpuProcess(list, 100)?.pid, 120);
	assert.equal(findGpuProcess(list, 200)?.pid, 210);
	assert.equal(findGpuProcess(list, 130), undefined);
	assert.equal(findGpuProcess(list.filter((p) => p.pid !== 120), 100), undefined);

	const [quoted, gaveUp] = parsePs('7 5 "C:\\VS Code\\Code.exe" --type=gpu-process --gpu-preferences=UA=\r\n8 5 "C:\\VS Code\\Code.exe" --type=gpu-process --use-gl=disabled --x\r\n');
	assert.equal(findGpuProcess([quoted], 5)?.pid, 7);
	assert.deepEqual([quoted, gaveUp].map(drawsWithoutGpu), [false, true]);
});

test("a multi-line paste reaches omp with carriage returns, and only pastes change", () => {
	assert.equal(pasteLineBreaks("\n\x1b[200~one\ntwo\r\n\n\x1b[201~\n"), "\n\x1b[200~one\rtwo\r\r\x1b[201~\n");
	assert.equal(pasteLineBreaks("\x1b[200~\x1b[201~"), "\x1b[200~\x1b[201~", "a picture");
});

test("every choice of the Tern chat settings reaches Tern as is, and anything else is Tern's own default", () => {
	const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"));
	const sections: { properties: Record<string, { type?: string; enum?: unknown[]; default?: unknown }> }[] = manifest.contributes.configuration;
	const own = { chatWidth: "reading", chatStyle: "reader", foldWork: true, foldThinking: false };
	assert.deepEqual(ternChat(() => undefined), own);
	assert.deepEqual(ternChat(() => "wide"), own, "a hand-edited value Tern does not know");
	for (const name of Object.keys(own) as (keyof typeof own)[]) {
		const setting = sections.map((s) => s.properties[`omp.tern.${name}`]).find(Boolean);
		assert.equal(setting?.default, own[name], name);
		const choices = setting?.enum ?? (setting?.type === "boolean" ? [true, false] : []);
		assert.ok(choices.length > 1, name);
		for (const choice of choices) assert.deepEqual(ternChat((n) => (n === name ? choice : undefined)), { ...own, [name]: choice });
	}
});

const HELLO = '{"r":"hello","v":1,"term":"tern","kinds":["text"],"cols":200,"dark":true}';
const QUERY = '\x1b_tsp;q;{"q":"hello","v":[1]}\x1b\\';

/** A TernHost on a fake webview and pseudoterminal. */
function fakeTern(hello?: unknown, size?: unknown) {
	const none = { dispose() {} };
	const posted: { type: string; data?: Uint8Array }[] = [];
	const writes: string[] = [];
	const sizes: number[][] = [];
	const state = new Map<string, unknown>([["tern.hello", hello], ["tern.size", size]]);
	let receive: (m: unknown) => void = () => {};
	let print: (data: string) => void = () => {};
	let gone = () => {};
	const uri = (fsPath: string) => ({ fsPath, toString: () => fsPath });
	const panel = {
		webview: {
			html: "",
			cspSource: "",
			asWebviewUri: (u: unknown) => u,
			onDidReceiveMessage: (l: typeof receive) => ((receive = l), none),
			postMessage: async (m: { type: string }) => posted.push(m),
		},
		onDidDispose: (l: () => void) => ((gone = l), none),
		onDidChangeViewState: () => none,
		dispose: () => gone(),
	};
	Object.assign(vscode, { Uri: { joinPath: () => uri("x"), file: uri }, ViewColumn: { Active: -1 }, ColorThemeKind: { Light: 1, HighContrastLight: 4 } });
	Object.assign(vscode.window, { createWebviewPanel: () => panel, activeColorTheme: { kind: 2 }, onDidChangeActiveColorTheme: () => none });
	const pty = {
		spawn: (_file: string, _args: string[], o: { cols: number; rows: number }) => {
			sizes.push([o.cols, o.rows]);
			return {
				pid: 7,
				onData: (l: typeof print) => ((print = l), none),
				onExit: () => none,
				write: (d: string) => writes.push(d),
				resize: (cols: number, rows: number) => sizes.push([cols, rows]),
				kill() {},
			};
		},
	};
	const ctx = { extensionUri: uri("x"), globalStorageUri: uri("x"), globalState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => void state.set(k, v) } };
	const host = new TernHost(ctx as unknown as vscode.ExtensionContext, pty, { file: "omp", args: [], env: {}, label: "test", notesFile: path.join(os.tmpdir(), "omp-notes-none.json") }, vscode.window.createOutputChannel("t", { log: true }));
	// The page's messages, without `ready`'s download of Tern.
	const page = (m: { type: string; [key: string]: unknown }) => {
		(host as unknown as { ready: boolean }).ready = true;
		receive(m);
	};
	const shown = () => posted.filter((m) => m.type === "output").map((m) => new TextDecoder().decode(m.data)).join("");
	return { host, page, print: (d: string) => print(d), shown, writes, sizes, state };
}

test("omp starts with its tab, before the page draws, stays native, and the page gets everything once it draws", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const tern = fakeTern({ version: TERN_VERSION, reply: HELLO });
	t.after(() => tern.host.dispose());
	assert.deepEqual(tern.sizes, [], "not before the caller listens to the host's events");
	t.mock.timers.tick(1);
	assert.deepEqual(tern.sizes, [[120, 40]]);
	tern.print(QUERY.slice(0, 12));
	tern.print(QUERY.slice(12));
	tern.print("first frame");
	assert.deepEqual(tern.writes, [`\x1b_tsp;r;${HELLO.replace("200", "120")}\x1b\\`], "answered once, at omp's width");

	tern.page({ type: "mounting" });
	assert.equal(tern.shown(), `${QUERY}first frame`);
	tern.page({ type: "resize", cols: 90, rows: 30 });
	tern.page({ type: "mounted" });
	assert.deepEqual(tern.sizes.at(-1), [90, 30]);
	assert.deepEqual(tern.state.get("tern.size"), { cols: 90, rows: 30 }, "the next tab starts omp at this size");
	assert.equal(tern.writes.length, 1, "the page has the whole interface, so omp need not send it again");
});

test("output past the limit is dropped for a page that never drew, and omp then sends its interface again", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const tern = fakeTern({ version: TERN_VERSION, reply: HELLO });
	t.after(() => tern.host.dispose());
	t.mock.timers.tick(1);
	tern.print("\x1b[>1u");
	tern.print("x".repeat(5 << 20));
	tern.print("later");
	tern.page({ type: "mounting" });
	assert.equal(tern.shown(), "\x1b[>1u", "only omp's modes");
	tern.page({ type: "mounted" });
	assert.match(tern.writes.at(-1) ?? "", /"ev":"error"/);
});

test("without an answer kept from this Tern version, omp gets the one that ships with it", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const tern = fakeTern({ version: "1.0.2", reply: HELLO });
	t.after(() => tern.host.dispose());
	t.mock.timers.tick(1);
	tern.print(QUERY);
	const [body] = tern.writes.map((w) => JSON.parse(w.slice("\x1b_tsp;r;".length, -2)));
	assert.deepEqual(body, { ...JSON.parse(TERN_HELLO), cols: 120, dark: true });
});

test("omp gets its hello at once while Tern still mounts, and again when it restarts in the tab", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const tern = fakeTern({ version: TERN_VERSION, reply: HELLO });
	t.after(() => tern.host.dispose());
	t.mock.timers.tick(1);
	tern.page({ type: "mounting" });
	tern.print(QUERY);
	assert.equal(tern.writes.length, 1, "mounting, not mounted");
	tern.page({ type: "resize", cols: 90, rows: 30 });
	tern.page({ type: "mounted" });
	tern.print("x");
	assert.equal(tern.writes.length, 1);
	tern.print(QUERY);
	assert.deepEqual(tern.writes.slice(1), [`\x1b_tsp;r;${HELLO.replace("200", "90")}\x1b\\`]);
});

test("omp starts at the last tab's size, which needs no resize when it fits, and the page's hello is kept for this Tern version", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const tern = fakeTern({ version: "0.0.1", reply: "{}" }, { cols: 90, rows: 30 });
	t.after(() => tern.host.dispose());
	t.mock.timers.tick(1);
	tern.page({ type: "mounting" });
	tern.page({ type: "resize", cols: 90, rows: 30 });
	tern.print(QUERY);
	assert.equal(tern.writes.length, 1, "the host answers, however long the page takes");
	tern.page({ type: "input", data: new TextEncoder().encode(`\x1b_tsp;r;${HELLO}\x1b\\`) });
	assert.deepEqual(tern.state.get("tern.hello"), { version: TERN_VERSION, reply: HELLO });
	t.mock.timers.tick(20_000);
	assert.deepEqual(tern.sizes, [[90, 30]], "one omp");
});

test("a tab closed at once starts no omp", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const tern = fakeTern();
	tern.host.dispose();
	t.mock.timers.tick(20_000);
	assert.deepEqual(tern.sizes, []);
});

test("tool locations keep Windows drive letters and lose their line and column", () => {
	assert.deepEqual(splitLocation("C:\\work\\src\\a.ts:12:3"), { file: "C:\\work\\src\\a.ts", line: 12, column: 3 });
	assert.deepEqual(splitLocation("/home/me/a.ts:7"), { file: "/home/me/a.ts", line: 7, column: undefined });
	assert.deepEqual(splitLocation("C:\\work"), { file: "C:\\work" });
	assert.deepEqual(splitLocation("src/a.ts"), { file: "src/a.ts" });
	assert.deepEqual(splitLocation("src/a.ts:10-20"), { file: "src/a.ts", line: 10, column: undefined });
});

test("the links of Tern's file chips open at their line", () => {
	assert.deepEqual(splitLocation("demo.ts#L42"), { file: "demo.ts", line: 42, column: undefined });
	assert.deepEqual(splitLocation("C:\\work\\a.ts#L42C7"), { file: "C:\\work\\a.ts", line: 42, column: 7 });
	assert.deepEqual(splitLocation("src/a.ts#L10-L20"), { file: "src/a.ts", line: 10, column: undefined });
	assert.deepEqual(splitLocation("notes#2.md"), { file: "notes#2.md" });
});

test("only older Tern versions count as older, so two omp-manager versions do not delete each other's renderer", () => {
	assert.equal(olderVersion("0.9.59", "0.9.60"), true);
	assert.equal(olderVersion("0.9.9", "0.9.60"), true, "numbers, not text");
	assert.equal(olderVersion("1.0.0", "0.9.60"), false, "a newer window's version stays");
	assert.equal(olderVersion("0.9.60", "0.9.60"), false);
	assert.equal(olderVersion("notes", "0.9.60"), false, "anything else stays");
});

test("an older Tern version stays 14 days after a newer one first saw it, for windows not reloaded yet", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tern-old-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	for (const name of ["1.0.2", TERN_VERSION, "99.0.0", "notes"]) fs.mkdirSync(path.join(root, "tern", name), { recursive: true });
	const left = () => fs.readdirSync(path.join(root, "tern")).sort();
	const all = left();
	const day = 24 * 60 * 60 * 1000;
	const now = Date.now();
	removeOldVersions(root, now + 100 * day);
	assert.deepEqual(left(), all, "the first sight only notes the time, however old the folder is");
	removeOldVersions(root, now + 13 * day);
	assert.deepEqual(left(), all);
	removeOldVersions(root, now + 15 * day);
	assert.deepEqual(left(), all.filter((n) => n !== "1.0.2"), "a newer window's version and other folders stay");
});

test("a Tern version in use again after a downgrade starts its 14 days anew", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tern-old-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const mark = path.join(root, "tern", TERN_VERSION, "superseded");
	fs.mkdirSync(path.dirname(mark), { recursive: true });
	fs.writeFileSync(mark, "");
	removeOldVersions(root);
	assert.equal(fs.existsSync(mark), false);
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
