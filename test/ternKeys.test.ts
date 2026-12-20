import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { parseChords, parsePress } from "../src/ternKeys";

const press = (code: string, mods: { ctrl?: boolean; shift?: boolean; alt?: boolean; meta?: boolean } = {}) => ({
	ctrl: false,
	shift: false,
	alt: false,
	meta: false,
	...mods,
	code,
});

test("presses in VS Code's keybinding spelling become the code and modifiers a KeyboardEvent carries", () => {
	assert.deepEqual(parsePress("ctrl+shift+p"), press("KeyP", { ctrl: true, shift: true }));
	assert.deepEqual(parsePress("F1"), press("F1"), "case does not matter");
	assert.deepEqual(parsePress("ctrl+\\"), press("Backslash", { ctrl: true }));
	assert.deepEqual(parsePress("ctrl+`"), press("Backquote", { ctrl: true }));
	assert.deepEqual(parsePress("ctrl+pagedown"), press("PageDown", { ctrl: true }));
	assert.deepEqual(parsePress("cmd+k"), press("KeyK", { meta: true }), "cmd is the meta key");
	assert.deepEqual(parsePress("alt+1"), press("Digit1", { alt: true }));
	for (const bad of ["ctrl+", "hyper+a", "ctrl+foo", "f25", ""]) assert.equal(parsePress(bad), undefined, bad);
});

test("two-part entries are chords; entries that name no key are reported, not guessed", () => {
	const { chords, invalid } = parseChords(["ctrl+alt+o n", "f1", "ctrl+bogus", 5, "a b c"]);
	assert.deepEqual(chords, [[press("KeyO", { ctrl: true, alt: true }), press("KeyN")], [press("F1")]]);
	assert.deepEqual(invalid, ["ctrl+bogus", "5", "a b c"]);
});

test("every default of omp.tern.vscodeKeys names a key", () => {
	const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"));
	const sections: { properties: Record<string, { default?: unknown }> }[] = manifest.contributes.configuration;
	const defaults = sections.map((s) => s.properties["omp.tern.vscodeKeys"]).find(Boolean)?.default;
	assert.ok(Array.isArray(defaults) && defaults.length > 0);
	assert.deepEqual(parseChords(defaults).invalid, []);
});
