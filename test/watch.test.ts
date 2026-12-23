import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { watchRequests } from "../src/launchRequests";
import { DirWatcher } from "../src/watch";

/** Collects what a watcher reports and waits for one of its events. */
function events() {
	const seen: (string | null)[] = [];
	const waiting: { want: string | null; resolve: () => void }[] = [];
	return {
		seen,
		push: (name: string | null) => {
			seen.push(name);
			for (const w of waiting) if (w.want === name) w.resolve();
		},
		next: (want: string | null) => new Promise<void>((resolve) => waiting.push({ want, resolve })),
	};
}

test("after an error the watcher asks for a reread, then names changes again", { timeout: 10_000 }, async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-watch-"));
	const watch = t.mock.method(fs, "watch");
	const logs: string[] = [];
	const e = events();
	const watcher = new DirWatcher(dir, e.push, { log: (m) => logs.push(m) });
	try {
		const reread = e.next(null);
		(watch.mock.calls[0].result as fs.FSWatcher).emit("error", new Error("EPERM"));
		await reread;
		assert.equal(watch.mock.callCount(), 2);
		assert.equal(logs.length, 2, "the failure and the recovery are logged");
		const named = e.next("a.json");
		fs.writeFileSync(path.join(dir, "a.json"), "{}");
		await named;
	} finally {
		watcher.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

for (const recursive of [false, true]) {
	test(`a folder deleted and made again is watched again${recursive ? ", with its subfolders" : ""}`, { timeout: 20_000 }, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-watch-"));
		const e = events();
		const watcher = new DirWatcher(dir, e.push, { recursive });
		try {
			const back = e.next(null);
			fs.rmSync(dir, { recursive: true, force: true });
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.ok(e.seen.length < 10, `${e.seen.length} events from the deletion`);
			fs.mkdirSync(dir, { recursive: true });
			await back;
			const named = e.next("a.json");
			fs.writeFileSync(path.join(dir, "a.json"), "{}");
			await named;
		} finally {
			watcher.dispose();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}

test("a disposed watcher does not start again", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const watch = t.mock.method(fs, "watch", () => {
		throw new Error("ENOENT");
	});
	const watcher = new DirWatcher("C:\\missing", () => assert.fail("nothing to report"));
	t.mock.timers.tick(1000);
	assert.equal(watch.mock.callCount(), 2);
	watcher.dispose();
	t.mock.timers.tick(120_000);
	assert.equal(watch.mock.callCount(), 2);
});

test("a request written while its watcher is down is considered once it works again", { timeout: 10_000 }, async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-watch-"));
	const watch = t.mock.method(fs, "watch");
	const e = events();
	const watcher = watchRequests(dir, e.push, () => {});
	try {
		(watch.mock.calls[0].result as fs.FSWatcher).emit("error", new Error("EPERM"));
		const considered = e.next("request.json");
		fs.writeFileSync(path.join(dir, "request.json"), "{}");
		await considered;
	} finally {
		watcher.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
