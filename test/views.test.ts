import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import * as vscode from "vscode";
import { normPath } from "../src/config";
import { SessionIndex } from "../src/sessions";
import type { SessionTracker } from "../src/tracker";
import type { UsageService } from "../src/usage";
import { OmpViewProvider, workspaceSessions } from "../src/views";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-views-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function writeSession(id: string, prompt: string | undefined, title = ""): string {
	const file = path.join(tmp, "bucket", `${id}.jsonl`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const lines = [
		{ type: "title", v: 1, title },
		{ type: "session", id, cwd: tmp, timestamp: "2026-12-09T01:00:00.000Z" },
		...(prompt === undefined ? [] : [{ type: "message", message: { role: "user", content: [{ type: "text", text: prompt }] } }]),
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

/** The sidebar's own page script on just enough of a page: its elements by id, their listeners, and what it draws. */
function openPage(saved?: unknown) {
	const none = { event: () => ({ dispose() {} }) }.event;
	Object.assign(vscode.workspace, { onDidChangeWorkspaceFolders: none });
	const provider = new OmpViewProvider(
		{ onDidChange: none } as unknown as SessionIndex,
		{ onDidChange: none } as unknown as SessionTracker,
		{ onDidChange: none } as unknown as UsageService,
		() => {},
	);
	const webview = { options: {}, html: "", onDidReceiveMessage: none };
	provider.resolveWebviewView({ webview, visible: false, onDidChangeVisibility: none, onDidDispose: none } as unknown as vscode.WebviewView);
	provider.dispose();
	const script = /<script[^>]*>([\s\S]*)<\/script>/.exec(webview.html)?.[1] ?? "";

	const target = () => {
		const listeners = new Map<string, ((e: unknown) => void)[]>();
		return {
			addEventListener: (type: string, listener: (e: unknown) => void) => void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
			fire: (type: string, e: unknown = {}) => {
				for (const l of listeners.get(type) ?? []) l(e);
			},
		};
	};
	const element = () => {
		const draws: string[] = [];
		return Object.assign(target(), {
			draws,
			value: "",
			dataset: {},
			classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
			setAttribute() {},
			querySelector: () => null,
			querySelectorAll: () => [],
			set innerHTML(html: string) {
				draws.push(html);
			},
		});
	};
	const elements = new Map<string, ReturnType<typeof element>>();
	const byId = (id: string) => {
		const found = elements.get(id) ?? element();
		elements.set(id, found);
		return found;
	};
	// Object.assign evaluates a setter; keep it a setter.
	for (const id of ["list", "usage-body"]) {
		const el = byId(id);
		Object.defineProperty(el, "innerHTML", { set: (html: string) => void el.draws.push(html) });
	}
	const window = target();
	const posted: unknown[] = [];
	let state = saved;
	const api = { getState: () => state, setState: (next: unknown) => void (state = structuredClone(next)), postMessage: (m: unknown) => void posted.push(m) };
	const document = { getElementById: byId, querySelectorAll: () => [], activeElement: null };
	new Function("window", "document", "acquireVsCodeApi", "setInterval", script)(window, document, () => api, () => 0);
	const send = (data: unknown) => window.fire("message", { data });
	return { list: byId("list"), usage: byId("usage-body"), window, posted, send, state: () => state };
}
const row = (title: string) => ({ file: `/s/${title}.jsonl`, id: title, title, detail: "", time: 0, cwd: "/", state: "working" });

test("rows stay in place while one is pressed, so the click still counts, and the redraw follows", async () => {
	const { list, window, send } = openPage();
	send({ type: "sessions", items: [row("a")], groupBy: "none" });
	const before = list.draws.length;
	list.fire("pointerdown", { button: 0 });
	send({ type: "sessions", items: [row("b"), row("a")], groupBy: "none" });
	assert.equal(list.draws.length, before, "no redraw during the press");
	window.fire("pointerup");
	assert.equal(list.draws.length, before, "nor before the click that follows the release");
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(list.draws.length, before + 1);
	assert.match(list.draws.at(-1) ?? "", /b\.jsonl/);
	send({ type: "sessions", items: [row("b"), row("a")], groupBy: "none" });
	assert.equal(list.draws.length, before + 1, "the same rows are not drawn again");
});

test("an empty list says whether other folders have sessions", () => {
	const { list, send } = openPage();
	send({ type: "sessions", items: [], groupBy: "date", elsewhere: true });
	assert.match(list.draws.at(-1) ?? "", /No sessions in this workspace/);
	send({ type: "sessions", items: [], groupBy: "date", elsewhere: false });
	assert.match(list.draws.at(-1) ?? "", /No sessions yet/);
});

test("the notice that omp is missing opens its setting", () => {
	const { usage, posted, send } = openPage();
	send({ type: "usage", groups: [], error: "omp was not found.", missing: true });
	assert.match(usage.draws.at(-1) ?? "", /data-setting="omp\.executable"/);
	usage.fire("click", { target: { closest: () => ({ dataset: { setting: "omp.executable" } }) } });
	assert.deepEqual(posted.at(-1), { type: "setting", id: "omp.executable" });
});

/** A click on the usage heading or limit with this key. */
const clickOn = (fold: string, key: string) => ({ target: { closest: (selector: string) => (selector === "[data-fold]" ? { dataset: { fold, key } } : null) } });

test("a click on a limit's line folds it to that line, the next page keeps it folded, and a click opens it again", () => {
	const limit = { used: 38, tone: "warn", dim: false, note: "runs out in 16h", foldedNote: "runs out in 16h", canReset: true, countdown: "Resets in 2d", clock: "Fri 4 PM", rows: [] };
	const week = { ...limit, key: "anthropic:Week", label: "Week", percent: "38%" };
	const fable = { ...limit, key: "anthropic:Fable week", label: "Fable week", account: "first", percent: "88%" };
	const message = { type: "usage", groups: [{ key: "anthropic", name: "Claude", inUse: false, top: "88%", limits: [week, fable], resets: [] }] };
	/** How many limits show their label, and how many their bar and their reset. */
	const shown = (html = "") => [/Fable week.*first.*runs out in 16h.*would empty.*88%/s.test(html), html.split('class="bar"').length - 1, html.split("Resets in 2d").length - 1];
	const page = openPage();
	page.send(message);
	assert.deepEqual(shown(page.usage.draws.at(-1)), [true, 2, 2]);
	page.usage.fire("click", clickOn("limits", "anthropic:Fable week"));
	assert.deepEqual(shown(page.usage.draws.at(-1)), [true, 1, 1]);
	assert.match(page.usage.draws.at(-1) ?? "", /data-key="anthropic:Fable week" aria-expanded="false"/);
	assert.match(page.usage.draws.at(-1) ?? "", /data-key="anthropic:Week" aria-expanded="true"/);
	const next = openPage(page.state());
	next.send(message);
	assert.deepEqual(shown(next.usage.draws.at(-1)), [true, 1, 1]);
	next.usage.fire("click", clickOn("limits", "anthropic:Fable week"));
	assert.deepEqual(shown(next.usage.draws.at(-1)), [true, 2, 2]);
});

test("a folded limit without a verdict shows its state in muted text, whatever the color of its meter", () => {
	const limit = { key: "k", label: "Week", used: 90, percent: "90%", tone: "warn", dim: true, foldedNote: "40m old", state: "40m old", canReset: false, rows: [] };
	const page = openPage({ collapsed: {}, limits: { k: true } });
	page.send({ type: "usage", groups: [{ key: "anthropic", name: "Claude", inUse: false, top: "90%", limits: [limit], resets: [] }] });
	assert.match(page.usage.draws.at(-1) ?? "", /<span class="note muted">40m old<\/span>/);
});

test("a click on a usage heading collapses it to its highest percent, and names show as text", () => {
	const { usage, send } = openPage();
	const limit = { label: "Week", used: 38, percent: "38%", tone: "normal", dim: false, canReset: false, rows: [] };
	send({ type: "usage", groups: [{ key: "anthropic:a", name: "Claude <b>", inUse: false, top: "71%", limits: [limit], resets: [] }] });
	assert.match(usage.draws.at(-1) ?? "", /Claude &lt;b&gt;.*Week.*38%/s);
	assert.doesNotMatch(usage.draws.at(-1) ?? "", /71%/);
	usage.fire("click", clickOn("providers", "anthropic:a"));
	assert.match(usage.draws.at(-1) ?? "", /71%/);
	assert.doesNotMatch(usage.draws.at(-1) ?? "", /Week/);
});

test("an open session without a prompt is listed, a closed one only with showEmpty", async () => {
	const settings: Record<string, unknown> = {};
	Object.assign(vscode.workspace, {
		getConfiguration: () => ({ get: <V>(key: string, fallback?: V) => (key in settings ? settings[key] : fallback) }),
	});
	const started = writeSession("started", undefined);
	writeSession("abandoned", undefined);
	const index = new SessionIndex({ root: tmp });
	const empty = (open: ReadonlyMap<string, unknown>) =>
		workspaceSessions(index, open)
			.filter((s) => s.empty)
			.map((s) => s.id)
			.sort();
	try {
		await index.ensure();
		assert.deepEqual(empty(new Map([[normPath(started), {}]])), ["started"]);
		settings["sessions.showEmpty"] = true;
		assert.deepEqual(empty(new Map()), ["abandoned", "started"]);
	} finally {
		index.dispose();
	}
});
