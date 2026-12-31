import assert = require("node:assert/strict");
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import * as vscode from "vscode";
import { activate } from "../src/extension";

// The extension from activate() on, in a window made of the parts of VS Code it uses. omp is a
// fake: a child process to live and die, and the records its hook would write.

interface FakeTerminal {
	processId: Promise<number>;
	creationOptions: { env?: Record<string, string>; shellArgs?: string[] };
	exitStatus?: { code?: number; reason: vscode.TerminalExitReason };
	show(): void;
	dispose(): void;
}
interface Row {
	file: string;
	state?: string;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-extension-"));
let agent = "";
let work = "";
let count = 0;
const settings: Record<string, unknown> = {};
/** Survives a restart of the extension, as VS Code's workspace state does. */
let workspaceState = new Map<string, unknown>();
let terminals: FakeTerminal[] = [];
let created: FakeTerminal[] = [];
let shown: FakeTerminal[] = [];
let messages: string[] = [];
let ran: string[] = [];
let deleted: string[] = [];
/** The process the next terminal of the extension starts. */
let host = process.pid;
/** The button to press on the next message, by its label. */
let press: string | undefined;
let commands = new Map<string, (arg?: unknown) => unknown>();
let provider: vscode.WebviewViewProvider | undefined;
let subscriptions: vscode.Disposable[] = [];
let children: ChildProcess[] = [];
const opened = new vscode.EventEmitter<FakeTerminal>();
const closed = new vscode.EventEmitter<FakeTerminal>();
const windowState = new vscode.EventEmitter<{ focused: boolean }>();
const none = () => ({ dispose() {} });

function addTerminal(processId: number, creationOptions: FakeTerminal["creationOptions"]): FakeTerminal {
	const terminal: FakeTerminal = {
		processId: Promise.resolve(processId),
		creationOptions,
		show: () => void shown.push(terminal),
		dispose: () => {
			terminals = terminals.filter((t) => t !== terminal);
			closed.fire(terminal);
		},
	};
	terminals.push(terminal);
	opened.fire(terminal);
	return terminal;
}

const answer = async (text: string, ...rest: unknown[]) => {
	const options = rest.find((r) => r !== null && typeof r === "object") as { detail?: string } | undefined;
	messages.push(options?.detail ? `${text} | ${options.detail}` : text);
	const choice = rest.includes(press) ? press : undefined;
	press = undefined;
	return choice;
};

const kept = { window: { ...vscode.window }, workspace: { ...vscode.workspace }, commands: { ...vscode.commands } };

beforeEach(() => {
	agent = path.join(root, `agent-${++count}`);
	work = path.join(root, `work-${count}`);
	fs.mkdirSync(work, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agent;
	for (const key of Object.keys(settings)) delete settings[key];
	Object.assign(settings, { notifyOnWarn: false, "notify.minWorkSeconds": 0, executable: path.join(root, "no-such-omp") });
	workspaceState = new Map();
	terminals = [];
	created = [];
	shown = [];
	host = process.pid;
	messages = [];
	ran = [];
	deleted = [];
	commands = new Map();
	children = [];
	Object.assign(vscode, {
		ThemeIcon: class {},
		ThemeColor: class {},
		TabInputTerminal: class {},
		FileSystemError: class {},
		TerminalLocation: { Panel: 1, Editor: 2 },
		ViewColumn: { Active: -1 },
		Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath }) },
		env: { remoteName: "none of this test's business", appName: "Code" },
	});
	Object.assign(vscode.window, {
		state: { focused: true },
		activeTerminal: undefined,
		tabGroups: { all: [] },
		onDidOpenTerminal: opened.event,
		onDidCloseTerminal: closed.event,
		onDidChangeWindowState: windowState.event,
		showInformationMessage: answer,
		showWarningMessage: answer,
		showErrorMessage: answer,
		registerWebviewViewProvider: (_id: string, p: vscode.WebviewViewProvider) => {
			provider = p;
			return none();
		},
		createTerminal: (options: FakeTerminal["creationOptions"]) => {
			const terminal = addTerminal(host, options);
			created.push(terminal);
			return terminal;
		},
	});
	Object.defineProperty(vscode.window, "terminals", { configurable: true, get: () => terminals });
	Object.assign(vscode.workspace, {
		getConfiguration: () => ({ get: <V>(key: string, fallback?: V) => (key in settings ? settings[key] : fallback) }),
		workspaceFolders: [{ name: "work", uri: { scheme: "file", fsPath: work } }],
		onDidChangeWorkspaceFolders: none,
		fs: { delete: async (uri: { fsPath: string }) => void deleted.push(uri.fsPath) },
	});
	Object.assign(vscode.commands, {
		registerCommand: (id: string, run: (arg?: unknown) => unknown) => {
			commands.set(id, run);
			return none();
		},
		executeCommand: async (command: string) => void ran.push(command),
	});
});

const stop = () => {
	for (const s of subscriptions) s.dispose();
	subscriptions = [];
};
afterEach(() => {
	stop();
	for (const child of children) child.kill();
	delete process.env.PI_CODING_AGENT_DIR;
	Object.defineProperty(vscode.window, "terminals", { configurable: true, writable: true, value: undefined });
	Object.assign(vscode.window, kept.window);
	Object.assign(vscode.workspace, kept.workspace);
	Object.assign(vscode.commands, kept.commands);
});

/** Activates the extension and opens its sidebar; `rows()` is what the sidebar lists. */
async function start() {
	const memento = (state: Map<string, unknown>) => ({ get: (key: string, fallback?: unknown) => state.get(key) ?? fallback, update: async (key: string, value: unknown) => void state.set(key, value) });
	await activate({
		subscriptions,
		asAbsolutePath: (p: string) => p,
		workspaceState: memento(workspaceState),
		globalState: memento(new Map()),
		globalStorageUri: { fsPath: path.join(root, `storage-${count}`) },
		extension: { packageJSON: { version: "1.0.0" } },
	} as unknown as vscode.ExtensionContext);
	let items: Row[] = [];
	const posts = new vscode.EventEmitter<void>();
	let receive: (m: unknown) => void = () => {};
	const webview = {
		postMessage: async (m: { type: string; items: Row[] }) => {
			if (m.type !== "sessions") return;
			items = m.items;
			posts.fire();
		},
		onDidReceiveMessage: (listener: typeof receive) => {
			receive = listener;
			return none();
		},
	};
	provider?.resolveWebviewView({ webview, visible: true, onDidChangeVisibility: none, onDidDispose: none } as unknown as vscode.WebviewView, undefined as never, undefined as never);
	const until = async (what: string, ok: () => boolean) => {
		for (let i = 0; !ok(); i++) {
			if (i > 400) assert.fail(`not within 8 s: ${what}`);
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	};
	receive({ type: "ready" });
	return {
		until,
		state: (file: string) => items.find((r) => r.file === file)?.state,
		listed: (file: string) => items.some((r) => r.file === file),
		click: (file: string) => receive({ type: "open", file }),
	};
}

function session(name: string): string {
	const file = path.join(agent, "sessions", "-work", `${name}.jsonl`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const lines = [
		{ type: "title", v: 1, title: `Title ${name}` },
		{ type: "session", id: `id-${name}`, cwd: work, timestamp: "2026-12-23T01:00:00.000Z" },
	];
	fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	return file;
}

/** A running process to stand for an omp. */
async function omp(): Promise<{ pid: number; kill(): Promise<void> }> {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
	children.push(child);
	await once(child, "spawn");
	return {
		pid: child.pid ?? 0,
		kill: async () => {
			const gone = once(child, "exit");
			child.kill();
			await gone;
		},
	};
}

/** Writes the record omp's hook would. */
function report(key: string, record: { pid: number; ppid?: number; launcherPpid?: number; sessionFile: string; state: string }): void {
	const dir = path.join(agent, "vscode-terminals");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify({ cwd: work, sessionId: `id-${path.basename(record.sessionFile, ".jsonl")}`, ...record }));
}
const keyOf = (t: FakeTerminal) => t.creationOptions.env?.OMP_VSCODE_TERMINAL ?? "";
const savedFiles = () => (workspaceState.get("omp.openSessions") as { sessionFile: string }[] | undefined)?.map((s) => s.sessionFile);

test("a killed omp of this window counts as closed, and a click resumes it in a tab that replaces the old one", async () => {
	const file = session("a");
	const w = await start();
	await w.until("the session is listed", () => w.listed(file));
	const process1 = await omp();
	host = process1.pid;
	w.click(file);
	await w.until("omp is launched", () => created.length === 1);
	report(keyOf(created[0]), { pid: process1.pid, sessionFile: file, state: "working" });
	await w.until("it works", () => w.state(file) === "working");
	await process1.kill();
	windowState.fire({ focused: true });
	await w.until("it no longer shows as open", () => w.state(file) === undefined);
	w.click(file);
	await w.until("omp is launched again", () => created.length === 2);
	assert.deepEqual(created[1].creationOptions.shellArgs?.slice(-2), ["--resume", file]);
	assert.deepEqual(terminals, [created[1]], "the dead tab is gone");
	assert.deepEqual(savedFiles(), [file]);
});

test("a killed omp in a shell is forgotten, and a click resumes its session instead of showing the shell", async () => {
	const file = session("a");
	const w = await start();
	const shell = addTerminal(process.ppid, {});
	const byHand = await omp();
	report(`pid-${byHand.pid}`, { pid: byHand.pid, ppid: process.ppid, sessionFile: file, state: "working" });
	await w.until("the shell's omp works", () => w.state(file) === "working");
	assert.deepEqual(savedFiles(), [file]);
	await byHand.kill();
	windowState.fire({ focused: true });
	await w.until("it no longer shows as open", () => w.state(file) === undefined);
	assert.deepEqual(savedFiles(), [], "not restored later");
	w.click(file);
	await w.until("omp is launched", () => created.length === 1);
	assert.deepEqual(shown, []);
	assert.ok(terminals.includes(shell), "the shell stays");
});

for (const launcher of [false, true]) {
	test(`an omp started inside a session does not take over its row, ${launcher ? "with" : "without"} the Windows restart launcher`, async () => {
		const [own, inner] = [session("own"), session("inner")];
		let w = await start();
		await w.until("the sessions are listed", () => w.listed(own));
		w.click(own);
		await w.until("omp is launched", () => created.length === 1);
		const key = keyOf(created[0]);
		const [outer, child] = [await omp(), await omp()];
		report(key, { pid: outer.pid, ...(launcher ? { ppid: 1, launcherPpid: host } : { ppid: host }), sessionFile: own, state: "working" });
		await w.until("it works", () => w.state(own) === "working");
		// The child inherited the key. Without a launcher its parent is the omp it was started from.
		const nested = { pid: child.pid, ...(launcher ? { ppid: 1, launcherPpid: outer.pid } : { ppid: outer.pid }), sessionFile: inner, state: "waiting" };
		report(key, nested);
		// A later record of the same omp shows that the one before it was read.
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(w.state(own), "working");
		assert.equal(w.state(inner), undefined);
		assert.deepEqual(savedFiles(), [own]);

		// The extension host restarts: the terminals live on, and the record on disk is the child's.
		stop();
		w = await start();
		await w.until("the session is still open", () => w.state(own) !== undefined);
		assert.equal(w.state(inner), undefined);
		assert.equal(created.length, 1, "the running session is not restored a second time");
		report(key, { pid: outer.pid, ppid: host, sessionFile: own, state: "waiting" });
		await w.until("its own reports count", () => w.state(own) === "waiting");
	});
}

test("an omp that restarts under the same terminal keeps its row", async () => {
	const file = session("a");
	const w = await start();
	await w.until("the session is listed", () => w.listed(file));
	w.click(file);
	await w.until("omp is launched", () => created.length === 1);
	const [first, second] = [await omp(), await omp()];
	const key = keyOf(created[0]);
	report(key, { pid: first.pid, ppid: host, sessionFile: file, state: "working" });
	await w.until("it works", () => w.state(file) === "working");
	await first.kill();
	windowState.fire({ focused: true });
	await w.until("it starts", () => w.state(file) === "launching");
	report(key, { pid: second.pid, ppid: host, sessionFile: file, state: "idle" });
	await w.until("it is back", () => w.state(file) === "idle");
	assert.equal(created.length, 1);
});

test("an omp that exits with an error says so and offers to resume; other closes say nothing", async () => {
	const file = session("a");
	const w = await start();
	await w.until("the session is listed", () => w.listed(file));
	const end = async (exitStatus: FakeTerminal["exitStatus"]) => {
		const before = created.length;
		w.click(file);
		await w.until("omp is launched", () => created.length > before);
		created[created.length - 1].exitStatus = exitStatus;
		created[created.length - 1].dispose();
	};
	press = "Resume";
	await end({ code: 3, reason: vscode.TerminalExitReason.User });
	await w.until("it is resumed", () => created.length === 2);
	assert.deepEqual(messages, ['omp exited with code 3 in "Title a"']);
	messages = [];
	// The Windows restart launcher of a killed omp ends with 0. omp's record, which it deletes when it exits as asked, is still there.
	const killed = await omp();
	report(keyOf(created[1]), { pid: killed.pid, ppid: host, sessionFile: file, state: "working" });
	await w.until("it works", () => w.state(file) === "working");
	await killed.kill();
	press = "Resume";
	created[1].exitStatus = { code: 0, reason: vscode.TerminalExitReason.Process };
	created[1].dispose();
	await w.until("it is resumed", () => created.length === 3);
	assert.deepEqual(messages, ['omp stopped unexpectedly in "Title a"']);
	messages = [];
	created[2].exitStatus = { code: undefined, reason: vscode.TerminalExitReason.User };
	created[2].dispose();
	// A new session left before its first prompt has no file, and older hooks leave its record.
	commands.get("omp.newSession")?.();
	await w.until("a new session is launched", () => created.length === 4);
	const left = await omp();
	report(keyOf(created[3]), { pid: left.pid, ppid: host, sessionFile: path.join(path.dirname(file), "unsaved.jsonl"), state: "idle" });
	await new Promise((resolve) => setTimeout(resolve, 1700));
	await left.kill();
	created[3].exitStatus = { code: 0, reason: vscode.TerminalExitReason.User };
	created[3].dispose();
	await end({ code: 0, reason: vscode.TerminalExitReason.Process });
	assert.deepEqual(messages, []);
});

test("a background session notifies when it finishes or asks, a session in view does not", async () => {
	const file = session("a");
	const w = await start();
	await w.until("the session is listed", () => w.listed(file));
	w.click(file);
	await w.until("omp is launched", () => created.length === 1);
	const process1 = await omp();
	const say = async (state: string) => {
		report(keyOf(created[0]), { pid: process1.pid, ppid: host, sessionFile: file, state });
		await w.until(state, () => w.state(file) === state);
	};
	await say("working");
	press = "Show";
	await say("waiting");
	await w.until("Show brings its tab up", () => shown.length === 1);
	assert.deepEqual(messages, ['"Title a" needs input']);
	await say("working");
	await say("idle");
	assert.deepEqual(messages, ['"Title a" needs input', '"Title a" finished']);
	Object.assign(vscode.window, { activeTerminal: created[0], tabGroups: { all: [{ activeTab: { input: new vscode.TabInputTerminal() } }] } });
	await say("working");
	await say("waiting");
	assert.equal(messages.length, 2);
});

test("the next waiting session is the one after the active session, then the first", async () => {
	const files = ["a", "b", "c"].map(session);
	const w = await start();
	await w.until("the sessions are listed", () => files.every(w.listed));
	const process1 = await omp();
	for (const [i, file] of files.entries()) {
		w.click(file);
		await w.until("omp is launched", () => created.length === i + 1);
		report(keyOf(created[i]), { pid: process1.pid, ppid: host, sessionFile: file, state: i === 1 ? "working" : "waiting" });
	}
	await w.until("all report", () => w.state(files[2]) === "waiting" && w.state(files[0]) === "waiting" && w.state(files[1]) === "working");
	const next = () => {
		shown = [];
		commands.get("omp.focusNextWaiting")?.();
		return shown[0];
	};
	Object.assign(vscode.window, { activeTerminal: created[0] });
	assert.equal(next(), created[2]);
	Object.assign(vscode.window, { activeTerminal: created[2] });
	assert.equal(next(), created[0]);
});

test("delete asks with a warning when omp cannot say whether the session runs, and refuses a running one", async () => {
	const file = session("a");
	const w = await start();
	await w.until("the session is listed", () => w.listed(file));
	const remove = async (button?: string) => {
		messages = [];
		press = button;
		await commands.get("omp.session.delete")?.({ file, id: "id-a" });
		press = undefined;
	};
	await remove("Delete");
	assert.match(messages[0], /Could not check whether an omp/);
	assert.deepEqual(deleted, [], "there is no plain Delete");
	await remove("Delete Anyway");
	assert.deepEqual(deleted, [file, file.replace(/\.jsonl$/, "")]);

	// `node session lease --json -- <id>` runs session.js in the current folder.
	const cwd = process.cwd();
	settings.executable = process.execPath;
	process.chdir(work);
	try {
		deleted = [];
		fs.writeFileSync(path.join(work, "session.js"), `console.log(JSON.stringify({ held: ["id-a"], unknown: [] }))`);
		await remove("Delete Anyway");
		assert.match(messages[0], /is running this session/);
		assert.deepEqual(deleted, []);
		fs.writeFileSync(path.join(work, "session.js"), `console.log(JSON.stringify({ held: [], unknown: [] }))`);
		await remove("Delete");
		assert.doesNotMatch(messages[0], /Could not check/);
		assert.equal(deleted.length, 2);
	} finally {
		process.chdir(cwd);
	}
});

test("status goes on after its watcher failed", async (t) => {
	const file = session("a");
	const watch = t.mock.method(fs, "watch");
	const w = await start();
	await w.until("the session is listed", () => w.listed(file));
	w.click(file);
	await w.until("omp is launched", () => created.length === 1);
	const process1 = await omp();
	const status = watch.mock.calls.find((c) => String(c.arguments[0]).endsWith("vscode-terminals"));
	(status?.result as fs.FSWatcher).emit("error", new Error("EPERM"));
	report(keyOf(created[0]), { pid: process1.pid, ppid: host, sessionFile: file, state: "waiting" });
	await w.until("the report arrives", () => w.state(file) === "waiting");
});

test("OMP: Refresh lists the first sessions of a new omp install", async () => {
	fs.mkdirSync(agent, { recursive: true });
	const w = await start();
	const file = session("first");
	commands.get("omp.refresh")?.();
	await w.until("the session is listed", () => w.listed(file));
});

test("the sidebar opens at startup only when asked to", async () => {
	await start();
	assert.deepEqual(ran, []);
	stop();
	settings.focusOnStartup = true;
	await start();
	assert.deepEqual(ran, ["workbench.view.extension.omp"]);
});
