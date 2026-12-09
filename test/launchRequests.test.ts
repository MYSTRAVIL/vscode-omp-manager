import assert = require("node:assert/strict");
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { LaunchRequestHandler, marksWindow, matchesFolder, parseRequest, sweep, takeRequest } from "../src/launchRequests";
import type { TerminalClose, TerminalTracker } from "../src/tracker";

const ID = "5b0c9e1e-7f0a-4d3c-9a43-0d2f6c1b8e77";
const NOW = 1_794_700_000_000;
const HOUR = 60 * 60 * 1000;
const APP = path.join(os.tmpdir(), "omp-launch-test", "app");

function request(fields: Record<string, unknown> = {}) {
	return {
		v: 1,
		id: ID,
		requester: "omp-remote",
		cwd: APP,
		args: ["--model", "anthropic/claude-sonnet-5", "--approval-mode", "yolo"],
		env: { OMP_REMOTE_SPAWN_ID: "k3j", OMP_REMOTE_MODE: "collab" },
		newWindow: false,
		createdAt: NOW,
		expiresAt: NOW + 1500,
		...fields,
	};
}

let dir: string;
let handler: LaunchRequestHandler | undefined;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-launch-"));
});
// One hook, in this order: a watcher holds its directory open, and Windows will not delete it meanwhile.
afterEach(() => {
	handler?.dispose();
	handler = undefined;
	ran.length = logs.length = 0;
	fs.rmSync(dir, { recursive: true, force: true });
});

function write(name: string, value: unknown): string {
	const file = path.join(dir, name);
	fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
	return file;
}

test("a valid v1 request parses; a wrong version, id, or field type does not", () => {
	const { v, requester, ...fields } = request();
	assert.deepEqual(parseRequest(JSON.stringify(request()), ID), fields);
	assert.equal(parseRequest("{not json", ID), undefined);
	assert.equal(parseRequest(JSON.stringify(request({ v: 2 })), ID), undefined);
	assert.equal(parseRequest(JSON.stringify(request()), "0d2f6c1b-other-id"), undefined, "id must equal the file name");
	assert.equal(parseRequest(JSON.stringify(request({ id: "..\\..\\x" })), "..\\..\\x"), undefined, "id pattern");
	assert.equal(parseRequest(JSON.stringify(request({ id: "short" })), "short"), undefined, "id length");
	assert.equal(parseRequest(JSON.stringify(request({ cwd: "app" })), ID), undefined, "relative cwd");
	assert.equal(parseRequest(JSON.stringify(request({ args: ["--model", 5] })), ID), undefined);
	assert.equal(parseRequest(JSON.stringify(request({ env: { OMP_REMOTE_MODE: 1 } })), ID), undefined);
	assert.equal(parseRequest(JSON.stringify(request({ newWindow: undefined })), ID), undefined);
	assert.equal(parseRequest(JSON.stringify(request({ expiresAt: "soon" })), ID), undefined);
});

test("only the exact folder matches a request's cwd", () => {
	assert.equal(matchesFolder(APP, [path.join(APP, "src"), APP]), true);
	assert.equal(matchesFolder(APP + path.sep, [APP]), true, "trailing separator on the request");
	assert.equal(matchesFolder(APP, [APP + path.sep]), true, "trailing separator on the folder");
	assert.equal(matchesFolder(APP, [path.dirname(APP)]), false, "parent folder");
	assert.equal(matchesFolder(APP, [path.join(APP, "src")]), false, "child folder");
	assert.equal(matchesFolder(APP, [`${APP}2`]), false, "sibling with the same prefix");
	// Windows paths are case-insensitive; elsewhere case matters.
	assert.equal(matchesFolder(APP.toUpperCase(), [APP]), process.platform === "win32");
});

test("a request for an open folder is claimed once, and an existing claim is left alone", () => {
	write(`${ID}.json`, request());
	const taken = takeRequest(dir, `${ID}.json`, [APP], NOW);
	assert.equal(taken?.id, ID);
	const claim = JSON.parse(fs.readFileSync(path.join(dir, `${ID}.claim`), "utf8"));
	assert.equal(claim.by, "omp-manager");
	assert.equal(takeRequest(dir, `${ID}.json`, [APP], NOW), undefined, "already claimed");

	const other = "7f0a4d3c-9a43-0d2f-6c1b-8e775b0c9e1e";
	write(`${other}.json`, request({ id: other }));
	const theirs = write(`${other}.claim`, { by: "omp-remote", pid: 1, at: NOW });
	assert.equal(takeRequest(dir, `${other}.json`, [APP], NOW), undefined);
	assert.deepEqual(JSON.parse(fs.readFileSync(theirs, "utf8")), { by: "omp-remote", pid: 1, at: NOW });
});

test("expired requests and requests for other folders are not claimed", () => {
	write(`${ID}.json`, request());
	assert.equal(takeRequest(dir, `${ID}.json`, [path.join(APP, "src"), path.dirname(APP)], NOW), undefined);
	assert.equal(takeRequest(dir, `${ID}.json`, [APP], NOW + 1500), undefined, "at expiresAt");
	assert.equal(fs.existsSync(path.join(dir, `${ID}.claim`)), false);
});

test("of several processes racing for one request, exactly one claims it", async () => {
	write(`${ID}.json`, request({ expiresAt: Date.now() + 60_000 }));
	const setup = path.join(__dirname, "setup.js");
	const mod = path.join(__dirname, "..", "src", "launchRequests.js");
	const startAt = Date.now() + 1500;
	// Each process spins until the same moment, then tries to take the request.
	const script = `const { takeRequest } = require(${JSON.stringify(mod)});
while (Date.now() < ${startAt});
process.stdout.write(takeRequest(${JSON.stringify(dir)}, ${JSON.stringify(`${ID}.json`)}, [${JSON.stringify(APP)}]) ? "won" : "lost");`;
	const run = promisify(execFile);
	const results = await Promise.all(Array.from({ length: 6 }, () => run(process.execPath, ["--require", setup, "-e", script])));
	assert.deepEqual(results.map((r) => r.stdout).sort(), ["lost", "lost", "lost", "lost", "lost", "won"]);
});

test("only a window that activated after a new-window request was made is marked", () => {
	const newWindow = parseRequest(JSON.stringify(request({ newWindow: true })), ID);
	const existing = parseRequest(JSON.stringify(request()), ID);
	assert.ok(newWindow && existing);
	assert.equal(marksWindow(newWindow, NOW), true, "activated at createdAt");
	assert.equal(marksWindow(newWindow, NOW + 4000), true);
	assert.equal(marksWindow(newWindow, NOW - 1), false, "already open");
	assert.equal(marksWindow(existing, NOW + 4000), false, "newWindow false");
});

test("sweep deletes requests expired over an hour ago with their claims, and keeps live ones", () => {
	const now = Date.now();
	const old = (file: string) => fs.utimesSync(file, (now - 2 * HOUR) / 1000, (now - 2 * HOUR) / 1000);
	write("stale-request-0001.json", request({ id: "stale-request-0001", expiresAt: now - HOUR - 1 }));
	write("stale-request-0001.claim", {});
	write("recent-request-01.json", request({ id: "recent-request-01", expiresAt: now - 1000 }));
	write("recent-request-01.claim", {});
	write("live-request-0001.json", request({ id: "live-request-0001", expiresAt: now + 1000 }));
	old(write("orphan-claim-0001.claim", {}));
	write("fresh-orphan-001.claim", {});
	old(write("broken-request-01.json", "{"));
	old(write("x.json.123.tmp", "{}"));
	sweep(dir, now);
	assert.deepEqual(fs.readdirSync(dir).sort(), [
		"fresh-orphan-001.claim",
		"live-request-0001.json",
		"recent-request-01.claim",
		"recent-request-01.json",
	]);
});

test("sweep deletes end markers over an hour old and keeps fresh ones, whose terminal may be closing now", () => {
	const now = Date.now();
	const old = (file: string) => fs.utimesSync(file, (now - 2 * HOUR) / 1000, (now - 2 * HOUR) / 1000);
	old(write("0f6d3c2a-6b1e-4c39-9a8e-2d7c5b1e4f00.ended", { v: 1, at: now - 2 * HOUR }));
	write("9a8e2d7c-5b1e-4f00-0f6d-3c2a6b1e4c39.ended", { v: 1, at: now });
	sweep(dir, now);
	assert.deepEqual(fs.readdirSync(dir), ["9a8e2d7c-5b1e-4f00-0f6d-3c2a6b1e4c39.ended"]);
});

// The handler, driven through start() with a fake tracker whose terminal closes the test fires.
const KEY = "0f6d3c2a-6b1e-4c39-9a8e-2d7c5b1e4f00";
const OTHER_KEY = "9a8e2d7c-5b1e-4f00-0f6d-3c2a6b1e4c39";
const CLOSE_WINDOW = "workbench.action.closeWindow";
const ran: string[] = [];
const logs: string[] = [];
Object.assign(vscode.commands, { executeCommand: async (command: string) => void ran.push(command) });

/**
 * Starts the handler in a window on APP that finds one launch request: a new-window request made as
 * the window activated, which marks it, unless `newWindow` is false. Returns the requests directory
 * and how to close a terminal.
 */
async function openWindow(newWindow: boolean) {
	process.env.PI_CODING_AGENT_DIR = dir;
	Object.assign(vscode.workspace, { workspaceFolders: [{ uri: { scheme: "file", fsPath: APP } }] });
	const requests = path.join(dir, "vscode-launch");
	fs.mkdirSync(requests);
	const now = Date.now();
	fs.writeFileSync(path.join(requests, `${ID}.json`), JSON.stringify(request({ newWindow, createdAt: now, expiresAt: now + 60_000 })));
	const closes = new vscode.EventEmitter<TerminalClose>();
	const log = (message: string) => void logs.push(message);
	const tracker = {
		log: { info: log, warn: log, error: log },
		launch: () => undefined,
		onDidCloseTerminal: closes.event,
	} as unknown as Pick<TerminalTracker, "launch" | "log" | "onDidCloseTerminal">;
	handler = new LaunchRequestHandler(tracker, { id: "mystravil.omp-manager", packageJSON: { version: "0.0.0" } }, now);
	await handler.start();
	assert.equal(logs.filter((l) => l.includes("this window was opened for it")).length, newWindow ? 1 : 0, "marked as asked");
	const ended = (key: string) => path.join(requests, `${key}.ended`);
	return {
		ended,
		markEnded: (key: string) => fs.writeFileSync(ended(key), JSON.stringify({ v: 1, at: Date.now() })),
		close: (key: string, last: boolean) => closes.fire({ key, last }),
	};
}

test("a marked window closes when the requester ended its last session, and the marker is consumed", async () => {
	const w = await openWindow(true);
	w.markEnded(KEY);
	w.close(KEY, true);
	assert.deepEqual(ran, [CLOSE_WINDOW]);
	assert.equal(fs.existsSync(w.ended(KEY)), false);
});

test("a marked window stays open when its last session was closed in VS Code", async () => {
	const w = await openWindow(true);
	w.close(KEY, true);
	assert.deepEqual(ran, []);
	assert.ok(logs.some((l) => l.includes("stays open")), logs.join("\n"));
});

test("a marker on a session that was not the last is consumed, and a later close in VS Code keeps the window", async () => {
	const w = await openWindow(true);
	w.markEnded(KEY);
	w.close(KEY, false);
	assert.equal(fs.existsSync(w.ended(KEY)), false, "consumed on a close that is not the last");
	w.close(OTHER_KEY, true);
	assert.deepEqual(ran, []);
});

test("a window that was not opened for a request consumes the marker and stays open", async () => {
	const w = await openWindow(false);
	w.markEnded(KEY);
	w.close(KEY, true);
	assert.equal(fs.existsSync(w.ended(KEY)), false);
	assert.deepEqual(ran, []);
});
