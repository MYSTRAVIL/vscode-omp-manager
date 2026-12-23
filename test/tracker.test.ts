import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import * as vscode from "vscode";
import { type SessionHost, TerminalHost, wantedRenderer } from "../src/hosts";
import { type LeaseState, leaseState, readLease } from "../src/lease";
import { SessionIndex, type SessionInfo } from "../src/sessions";
import { type LaunchOptions, SessionTracker } from "../src/tracker";

const OLD = "C:\\s\\old.jsonl";
const NEW = "C:\\s\\new.jsonl";
const session = (file: string, id: string) => ({ file, id }) as SessionInfo;
// `old.jsonl` went on in `new.jsonl`, which `--resume old.jsonl` opens on omp 18.13.2+.
const index = {
	find: (file: string) => (file === OLD ? session(OLD, "old-id") : file === NEW ? session(NEW, "new-id") : undefined),
	continuations: (file: string) => (file === OLD ? [session(NEW, "new-id")] : []),
} as unknown as SessionIndex;

const prompts: unknown[][] = [];
let answer: string | undefined;
Object.assign(vscode.window, {
	showWarningMessage: async (...args: unknown[]) => {
		prompts.push(args);
		return answer;
	},
});
afterEach(() => {
	prompts.length = 0;
	answer = undefined;
});

/** The terminal of the session the hook reported for `sessionId` or `pid`. */
const terminalOf = (t: SessionTracker, sessionId: string, pid: number) => (t.hostOf(sessionId, pid) as TerminalHost | undefined)?.terminal;

/** A tracker whose lease check is `lease` and whose launches are recorded instead of run. */
function tracker(lease: (ids: readonly string[]) => Promise<LeaseState>) {
	const asked: (readonly string[])[] = [];
	const launched: LaunchOptions[] = [];
	const t = new SessionTracker({} as vscode.ExtensionContext, "hook.ts", index, (ids) => {
		asked.push(ids);
		return lease(ids);
	});
	Object.assign(t, { launch: (opts: LaunchOptions) => launched.push(opts) });
	return { t, asked, launched };
}

test("resuming a session another omp holds asks first, and Cancel launches nothing", async () => {
	const { t, asked, launched } = tracker(async () => "held");
	await t.open({ sessionFile: OLD, cwd: "C:\\work" });
	assert.deepEqual(asked, [["old-id", "new-id"]], "asks about the file and the copies it went on in");
	assert.equal(prompts.length, 1);
	assert.equal(prompts[0][0], "This session is open in another omp process.");
	const options = prompts[0][1];
	assert.ok(options && typeof options === "object" && "modal" in options && options.modal === true, "modal");
	assert.deepEqual(prompts[0].slice(2), ["Open a fork"], "Cancel is the modal's own close button");
	assert.deepEqual(launched, []);
});

test("Open a fork resumes a held session as before", async () => {
	const { t, launched } = tracker(async () => "held");
	answer = "Open a fork";
	await t.open({ sessionFile: NEW, cwd: "C:\\work", location: "panel" });
	assert.deepEqual(launched, [{ sessionFile: NEW, cwd: "C:\\work", location: "panel" }]);
});

test("a session no other omp holds, or whose lease check failed, resumes without a prompt", async () => {
	for (const state of ["free", "unknown"] as const) {
		const { t, launched } = tracker(async () => state);
		await t.open({ sessionFile: OLD });
		assert.equal(prompts.length, 0);
		assert.deepEqual(launched, [{ sessionFile: OLD }]);
	}
});

test("a session missing from the index and a new session launch without a lease check", async () => {
	const { t, asked, launched } = tracker(async () => "held");
	await t.open({ sessionFile: "C:\\s\\unlisted.jsonl" });
	await t.open({ cwd: "C:\\work" });
	assert.deepEqual(asked, []);
	assert.equal(prompts.length, 0);
	assert.equal(launched.length, 2);
});

test("a second click during the lease check launches once", async () => {
	// lib is ES2022, which has no Promise.withResolvers.
	let release!: (state: LeaseState) => void;
	const lease = new Promise<LeaseState>((resolve) => (release = resolve));
	const { t, launched } = tracker(() => lease);
	const first = t.open({ sessionFile: OLD });
	await t.open({ sessionFile: OLD });
	release("free");
	await first;
	assert.equal(launched.length, 1);
});

test("readLease reads omp 18.16.0 lease output and rejects anything else", () => {
	const out = '{"held":["01a1a08a-9539-7185-8d1d-27be486a41d9"],"unknown":["busy"]}\n';
	assert.equal(readLease(out, ["busy", "01a1a08a-9539-7185-8d1d-27be486a41d9"]), "held");
	assert.equal(readLease(out, ["other"]), "free");
	assert.equal(readLease(out, ["other", "busy"]), "unknown", "omp could not tell");
	assert.equal(readLease('{"held":[],"unknown":[]}', ["other"]), "free");
	assert.throws(() => readLease("error: Unknown action lease", ["x"]), "an omp without the lease action");
	assert.throws(() => readLease("{}", ["x"]));
});

test("a lease is unknown, not free, when omp cannot run", async () => {
	const pathVar = process.env.PATH;
	process.env.PATH = "";
	try {
		assert.equal(await leaseState(["x"]), "unknown");
	} finally {
		process.env.PATH = pathVar;
	}
});

test("a lease is unknown when omp is a .cmd file, which Node refuses to spawn", { skip: process.platform !== "win32" }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-lease-"));
	const { PATH: pathVar, PATHEXT: pathExt } = process.env;
	fs.writeFileSync(path.join(dir, "omp.cmd"), "@echo {}\r\n");
	process.env.PATH = dir;
	process.env.PATHEXT = ".CMD";
	try {
		assert.equal(await leaseState(["x"]), "unknown");
	} finally {
		process.env.PATH = pathVar;
		process.env.PATHEXT = pathExt;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("restore finds a saved session that /move or omp mv moved, by its unchanged file name", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sessions-"));
	const sessions = new SessionIndex({ root });
	const name = "2026-12-15T04-11-38-977Z_01a277e6-1c61-745f-b11c-fcd424f53d96.jsonl";
	const write = (bucket: string, file: string, id: string, cwd: string) => {
		fs.mkdirSync(path.join(root, bucket), { recursive: true });
		const header = [JSON.stringify({ type: "title", v: 1, title: "t" }), JSON.stringify({ type: "session", id, cwd, timestamp: "2026-12-15T04:11:38.977Z" })];
		fs.writeFileSync(path.join(root, bucket, file), `${header.join("\n")}\n`);
		return path.join(root, bucket, file);
	};
	try {
		// omp moved the session from bucket -old to -new and rewrote the header's cwd.
		const moved = write("-new", name, "01a277e6-1c61-745f-b11c-fcd424f53d96", "C:\\work\\new");
		const kept = write("-old", "2026-12-14T00-00-00-000Z_kept.jsonl", "kept", "C:\\work\\old");
		const t = new SessionTracker({} as vscode.ExtensionContext, "hook.ts", sessions);
		const { locate } = t as unknown as { locate(saved: { sessionFile: string; cwd: string }[]): Promise<{ sessionFile: string; cwd: string }[]> };
		const found = await locate.call(t, [
			{ sessionFile: path.join(root, "-old", name), cwd: "C:\\work\\old" },
			{ sessionFile: kept, cwd: "C:\\work\\old" },
			{ sessionFile: path.join(root, "-old", "2026-12-13T00-00-00-000Z_deleted.jsonl"), cwd: "C:\\work\\old" },
		]);
		assert.deepEqual(found, [
			{ sessionFile: moved, cwd: "C:\\work\\new" },
			{ sessionFile: kept, cwd: "C:\\work\\old" },
		]);
	} finally {
		sessions.dispose();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("hostOf finds an open omp session by the session id or the omp pid its hook reported", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tracker-"));
	try {
		const ctx = { workspaceState: { get: () => [], update: async () => {} } } as unknown as vscode.ExtensionContext;
		const t = new SessionTracker(ctx, "hook.ts", index);
		const inner = t as unknown as { track(host: SessionHost, key: string, cwd: string): unknown; applyMapFile(file: string): void };
		const [a, b, unreported] = ["a", "b", "unreported"].map((name) => ({ name }) as vscode.Terminal);
		for (const [key, terminal] of [["key-a", a], ["key-b", b], ["key-u", unreported]] as const) inner.track(new TerminalHost(terminal), key, "C:\\work");
		// What the hook writes. A record whose pid is not alive counts as stale, so a is this process.
		const report = (key: string, fields: Record<string, unknown>) => {
			const file = path.join(dir, `${key}.json`);
			fs.writeFileSync(file, JSON.stringify({ sessionFile: OLD, cwd: "C:\\work", state: "idle", ...fields }));
			inner.applyMapFile(file);
		};
		report("key-a", { pid: process.pid, sessionId: "id-a" });
		report("key-b", { sessionId: "id-b" });

		assert.equal(terminalOf(t, "id-a", 1), a, "by session id");
		assert.equal(terminalOf(t, "other", process.pid), a, "by omp pid");
		assert.equal(terminalOf(t, "id-b", 1), b, "a record without a pid still names its session");
		assert.equal(terminalOf(t, "other", 1), undefined, "neither");

		// The session in a terminal changes: /new, /resume, a fork. The record keeps its key and gets a new file.
		report("key-a", { pid: process.pid, sessionId: "id-a2", sessionFile: NEW });
		assert.equal(terminalOf(t, "id-a", 1), undefined, "the old session is gone from it");
		assert.equal(terminalOf(t, "id-a2", 1), a);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("adopts the shell terminal whose pid is omp's parent, or its Windows restart launcher's parent", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tracker-"));
	const ctx = { workspaceState: { get: () => [], update: async () => {} } } as unknown as vscode.ExtensionContext;
	const t = new SessionTracker(ctx, "hook.ts", index);
	const inner = t as unknown as { pids: Map<vscode.Terminal, number>; applyMapFile(file: string): void };
	// Negative pids: no real process, so the records' own (alive) pid matches none of them.
	const [parent, launcher, other] = [-2, -3, -4].map((pid) => {
		const shell = { name: String(pid) } as vscode.Terminal;
		inner.pids.set(shell, pid);
		return shell;
	});
	Object.assign(vscode.window, { terminals: [parent, launcher, other] });
	try {
		// What the hook writes for omp started by hand. A record whose pid is not alive counts as stale.
		const report = (sessionId: string, fields: Record<string, unknown>) => {
			const file = path.join(dir, `pid-${sessionId}.json`);
			fs.writeFileSync(file, JSON.stringify({ pid: process.pid, sessionFile: OLD, sessionId, cwd: "C:\\work", state: "idle", ...fields }));
			inner.applyMapFile(file);
		};
		report("by-ppid", { ppid: -2 });
		report("by-launcher", { ppid: 1, launcherPpid: -3 });
		report("unmatched", { ppid: 1, launcherPpid: 2 });

		assert.equal(terminalOf(t, "by-ppid", 0), parent, "omp started straight from the shell");
		assert.equal(terminalOf(t, "by-launcher", 0), launcher, "omp under its Windows restart launcher");
		assert.equal(terminalOf(t, "unmatched", 0), undefined, "no terminal runs it");
	} finally {
		Object.assign(vscode.window, { terminals: undefined });
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a dead record that another window is deleting does not fail activation", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tracker-"));
	const ctx = { workspaceState: { get: () => [], update: async () => {} } } as unknown as vscode.ExtensionContext;
	const inner = new SessionTracker(ctx, "hook.ts", index) as unknown as { applyMapFile(file: string): void };
	const file = path.join(dir, "pid-1.json");
	try {
		fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 31 - 1, sessionFile: OLD }));
		// What Windows answers while a delete by another window is pending.
		const rmSync = t.mock.method(fs, "rmSync", () => {
			throw Object.assign(new Error(`EPERM, Permission denied: '${file}'`), { code: "EPERM" });
		});
		assert.doesNotThrow(() => inner.applyMapFile(file));
		assert.equal(rmSync.mock.callCount(), 1, "the dead record was due for deletion");
	} finally {
		t.mock.restoreAll();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a watcher event without a file name rereads every record, so a burst the watcher lost still reports", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tracker-"));
	try {
		const ctx = { workspaceState: { get: () => [], update: async () => {} } } as unknown as vscode.ExtensionContext;
		const t = new SessionTracker(ctx, "hook.ts", index);
		const inner = t as unknown as {
			track(host: SessionHost, key: string, cwd: string): unknown;
			onMapDirEvent(dir: string, name: string | null): void;
		};
		const terminal = { name: "a" } as vscode.Terminal;
		inner.track(new TerminalHost(terminal), "key-a", "C:\\work");
		fs.writeFileSync(path.join(dir, "key-a.json"), JSON.stringify({ pid: process.pid, sessionFile: OLD, sessionId: "id-a", cwd: "C:\\work" }));
		// What fs.watch on Windows delivers once its change buffer overflowed.
		inner.onMapDirEvent(dir, null);
		assert.equal(terminalOf(t, "id-a", 1), terminal);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a launch silent past the report timeout is looked up on disk, and only a window that never saw the hook load warns", (t) => {
	const agent = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agent-"));
	const dir = path.join(agent, "vscode-terminals");
	fs.mkdirSync(dir);
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const ctx = { workspaceState: { get: () => [], update: async () => {} } } as unknown as vscode.ExtensionContext;
	const newWindow = () => {
		const win = new SessionTracker(ctx, "hook.ts", index);
		const inner = win as unknown as { track(host: SessionHost, key: string, cwd: string): object; watchForReport(entry: object): void };
		const launch = (key: string) => {
			const terminal = { name: key } as vscode.Terminal;
			inner.watchForReport(inner.track(new TerminalHost(terminal), key, "C:\\work"));
			return terminal;
		};
		return { win, launch };
	};
	const silence = 10 * 60_000;
	try {
		const fresh = newWindow();
		fresh.launch("key-first");
		t.mock.timers.tick(silence);
		assert.equal(prompts.length, 1, "no terminal of this window has loaded the hook");

		prompts.length = 0;
		const { win, launch } = newWindow();
		const missed = launch("key-missed");
		// The hook wrote the record, and the watcher event for it was lost.
		fs.writeFileSync(path.join(dir, "key-missed.json"), JSON.stringify({ pid: process.pid, sessionFile: OLD, sessionId: "id-missed", cwd: "C:\\work" }));
		t.mock.timers.tick(silence);
		assert.equal(terminalOf(win, "id-missed", 1), missed, "read from disk at the timeout");

		launch("key-stuck");
		t.mock.timers.tick(silence);
		assert.equal(prompts.length, 0, "the hook loads in this window, so a stuck omp is no -e problem");
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		fs.rmSync(agent, { recursive: true, force: true });
	}
});

test("a launch's own renderer wins, the panel holds only terminals, and otherwise omp.renderer decides", (t) => {
	const { getConfiguration } = vscode.workspace;
	t.after(() => Object.assign(vscode.workspace, { getConfiguration }));
	const setting = (renderer: unknown) =>
		Object.assign(vscode.workspace, { getConfiguration: () => ({ get: <V>(key: string, fallback?: V) => (key === "renderer" ? renderer : fallback) }) });
	setting(undefined);
	assert.equal(wantedRenderer({}), "terminal", "the default");
	setting("tern");
	assert.equal(wantedRenderer({}), "tern");
	assert.equal(wantedRenderer({ location: "editor" }), "tern");
	assert.equal(wantedRenderer({ location: "panel" }), "terminal", "Open in Panel");
	assert.equal(wantedRenderer({ renderer: "terminal" }), "terminal", "New Session in Terminal");
	setting("terminal");
	assert.equal(wantedRenderer({ renderer: "tern" }), "tern", "New Session in Tern");
	setting("something else");
	assert.equal(wantedRenderer({}), "terminal");
});

test("the saved list keeps each session's renderer, and restore reopens it there; older entries reopen in terminals", async () => {
	let saved: unknown;
	const ctx = { workspaceState: { get: () => [], update: async (_key: string, value: unknown) => void (saved = value) } } as unknown as vscode.ExtensionContext;
	const t = new SessionTracker(ctx, "hook.ts", index);
	const inner = t as unknown as {
		track(host: SessionHost, key: string, cwd: string, sessionFile?: string): unknown;
		save(): void;
		restore(sessions: unknown[]): Promise<void>;
	};
	inner.track({ renderer: "tern" } as SessionHost, "key-t", "C:\\a", OLD);
	inner.track(new TerminalHost({ name: "t" } as vscode.Terminal), "key-v", "C:\\b", NEW);
	inner.save();
	assert.deepEqual(saved, [
		{ sessionFile: OLD, cwd: "C:\\a", renderer: "tern", key: "key-t" },
		{ sessionFile: NEW, cwd: "C:\\b", renderer: "terminal", key: "key-v" },
	]);

	const fresh = new SessionTracker(ctx, "hook.ts", index);
	const launched: LaunchOptions[] = [];
	Object.assign(fresh, {
		launch: (opts: LaunchOptions) => {
			launched.push(opts);
			return { renderer: opts.renderer, processId: Promise.resolve(1) };
		},
	});
	await (fresh as unknown as typeof inner).restore([...(saved as unknown[]), { sessionFile: "C:\\s\\before-tern.jsonl", cwd: "C:\\c" }]);
	assert.deepEqual(
		launched.map((o) => [o.sessionFile, o.renderer]),
		[
			[OLD, "tern"],
			[NEW, "terminal"],
			["C:\\s\\before-tern.jsonl", "terminal"],
		],
	);
});
