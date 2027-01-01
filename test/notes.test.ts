import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { type Note, PendingNotes } from "../src/notes";

function setup(t: TestContext, before?: Note[]) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-notes-"));
	const file = path.join(dir, "deep", "key.json");
	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	let changes = 0;
	const notes = new PendingNotes(file, () => changes++, before);
	t.after(() => {
		notes.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined);
	return { file, notes, read, changes: () => changes };
}

test("notes and picks wait as lines, and can be changed, deleted and taken back", (t) => {
	const { notes, read } = setup(t);
	notes.add("a.mp4 at 0:01.00", "too dark");
	notes.add("a.mp4 at 0:02.00", "");
	notes.pick("looks/b 1.webp", true);
	notes.pick("looks/c.webp", true);
	notes.pick("looks/c.webp", true);
	assert.deepEqual(read(), { text: 'a.mp4 at 0:01.00: too dark\na.mp4 at 0:02.00\nPick: "looks/b 1.webp"\nPick: looks/c.webp' });
	notes.pick("looks/b 1.webp", false);
	notes.edit(notes.list[1].id, "here");
	notes.remove(notes.list[0].id);
	assert.deepEqual(read(), { text: "a.mp4 at 0:02.00: here\nPick: looks/c.webp" });
	notes.pick("looks/c.webp", false);
	notes.remove(notes.list[0].id);
	assert.equal(read(), undefined);
});

test("what a message took is gone, also for a note made before the bar noticed", (t) => {
	const { file, notes, read, changes } = setup(t);
	notes.add("a", "1");
	fs.rmSync(file);
	t.mock.timers.tick(300);
	assert.deepEqual(notes.list, []);
	assert.equal(changes(), 2);
	notes.add("a", "2");
	fs.rmSync(file);
	notes.add("a", "3");
	assert.deepEqual(read(), { text: "a: 3" });
});

test("sending without a message: an omp that does not take the notes leaves them waiting", (t) => {
	const { file, notes, read } = setup(t);
	notes.send();
	assert.equal(read(), undefined, "nothing to send");
	notes.add("a", "1");
	notes.send();
	assert.deepEqual([notes.state, read()], ["sending", { text: "a: 1", send: true }]);
	t.mock.timers.tick(6000);
	assert.deepEqual([notes.state, read()], ["refused", { text: "a: 1" }]);
	notes.send();
	fs.rmSync(file);
	t.mock.timers.tick(300);
	assert.deepEqual([notes.state, notes.list.length], ["waiting", 0]);
});

test("notes come back with their session, and none of them can press a key", (t) => {
	const { notes, read } = setup(t, [{ id: 9, kind: "note", where: "a", text: "before" }]);
	assert.deepEqual(read(), { text: "a: before" });
	notes.add("b", "x\x1b[201~\ry\nz\u009b");
	assert.deepEqual(read(), { text: "a: before\nb: x [201~ y z" });
	assert.equal(new Set(notes.list.map((n) => n.id)).size, 2);
});
