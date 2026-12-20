// Which keys a Tern session hands to VS Code instead of omp: the `omp.tern.vscodeKeys` setting,
// parsed here and matched in the webview by `KeyboardEvent.code` and the modifier flags.

/** One key press as the webview matches it. */
export interface KeySpec {
	ctrl: boolean;
	shift: boolean;
	alt: boolean;
	meta: boolean;
	/** `KeyboardEvent.code`, the physical key. */
	code: string;
}

/** One press, or a chord's first press with the second following it (`ctrl+k ctrl+s`). */
export type Chord = readonly KeySpec[];

const NAMED: Record<string, string> = {
	tab: "Tab",
	enter: "Enter",
	escape: "Escape",
	space: "Space",
	backspace: "Backspace",
	delete: "Delete",
	insert: "Insert",
	home: "Home",
	end: "End",
	pageup: "PageUp",
	pagedown: "PageDown",
	up: "ArrowUp",
	down: "ArrowDown",
	left: "ArrowLeft",
	right: "ArrowRight",
	"`": "Backquote",
	"-": "Minus",
	"=": "Equal",
	"[": "BracketLeft",
	"]": "BracketRight",
	"\\": "Backslash",
	";": "Semicolon",
	"'": "Quote",
	",": "Comma",
	".": "Period",
	"/": "Slash",
};

function keyCode(name: string): string | undefined {
	if (/^[a-z]$/.test(name)) return `Key${name.toUpperCase()}`;
	if (/^[0-9]$/.test(name)) return `Digit${name}`;
	if (/^f([1-9]|1[0-9]|2[0-4])$/.test(name)) return name.toUpperCase();
	return NAMED[name];
}

/** One press in VS Code's keybinding spelling (`ctrl+shift+p`, `f1`, `ctrl+\``), or undefined when it names no key. */
export function parsePress(text: string): KeySpec | undefined {
	const spec: KeySpec = { ctrl: false, shift: false, alt: false, meta: false, code: "" };
	// `+` splits the parts; a trailing `+` is the plus key itself, which has no fixed code.
	const parts = text.trim().toLowerCase().split("+");
	const key = parts.pop();
	for (const mod of parts) {
		if (mod === "ctrl") spec.ctrl = true;
		else if (mod === "shift") spec.shift = true;
		else if (mod === "alt") spec.alt = true;
		else if (mod === "meta" || mod === "cmd" || mod === "win") spec.meta = true;
		else return undefined;
	}
	const code = key ? keyCode(key) : undefined;
	if (!code) return undefined;
	spec.code = code;
	return spec;
}

/** The chords in `entries`, with the entries that are not valid key names. */
export function parseChords(entries: readonly unknown[]): { chords: Chord[]; invalid: string[] } {
	const chords: Chord[] = [];
	const invalid: string[] = [];
	for (const entry of entries) {
		const presses = typeof entry === "string" ? entry.trim().split(/\s+/).map(parsePress) : [];
		if (presses.length < 1 || presses.length > 2 || presses.some((p) => !p)) invalid.push(String(entry));
		else chords.push(presses as KeySpec[]);
	}
	return { chords, invalid };
}
