// @ts-check
// The page of a Tern session: mounts Tern's renderer on the canvas and relays bytes between it
// and omp's pseudoterminal in the extension. Also keeps keys and pastes where they belong:
// VS Code's webview wrapper would otherwise take Ctrl+C/V as copy and paste and run every
// shortcut, such as Ctrl+P, in the workbench as well as in omp.

// @ts-ignore acquireVsCodeApi is defined by VS Code in webviews.
const vscode = acquireVsCodeApi();
const post = (/** @type {any} */ message) => vscode.postMessage(message);

const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById("tern"));
const status = /** @type {HTMLElement} */ (document.getElementById("status"));
const statusText = /** @type {HTMLElement} */ (status.querySelector(".message"));
const reopen = /** @type {HTMLButtonElement} */ (status.querySelector("button"));
reopen.addEventListener("click", () => post({ type: "reopen" }));

/** `banner`: a bar at the bottom that leaves the last output readable. @param {string} text @param {{ error?: boolean, offer?: boolean, banner?: boolean }} [how] */
function showStatus(text, how = {}) {
	statusText.textContent = text;
	status.className = ["shown", how.error ? "error" : "", how.offer ? "offer" : "", how.banner ? "banner" : ""].join(" ");
	if (how.offer) reopen.focus();
}

/** Tern cannot draw this session: say why and offer a VS Code terminal. @param {string} text */
function fail(text) {
	post({ type: "failed", message: text });
	showStatus(text, { error: true, offer: true });
}

document.addEventListener("securitypolicyviolation", (e) => post({ type: "log", text: `blocked by the content security policy: ${e.blockedURI} (${e.violatedDirective})` }));

/** @type {any} */
let surface;
let starting = false;
/** `reading` or `full`, from `omp.tern.chatWidth`. */
let chatWidth = "reading";

function focus() {
	// Characters reach Tern only through its hidden text field beside the canvas, which is aria-hidden
	// while nothing takes text. With the canvas focused, only keys like Enter and Ctrl chords arrive.
	// Focus on anything else in the page stays there.
	const at = document.activeElement;
	if (!at || at === document.body || at === canvas) {
		const field = /** @type {HTMLElement | null} */ (canvas.parentElement?.querySelector("textarea:not([aria-hidden])"));
		(field ?? canvas).focus();
	}
	surface?.focus();
}
window.addEventListener("focus", focus);

// ---- Keys ----

/** @typedef {{ ctrl: boolean, shift: boolean, alt: boolean, meta: boolean, code: string }} KeySpec */
/** Chords VS Code keeps, from `omp.tern.vscodeKeys`. @type {KeySpec[][]} */
let chords = [];
const MODIFIERS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock"]);
/** A chord's first press went to VS Code, which now waits for the second. */
let armed = false;
/** Keys whose press went to VS Code, so their release does too. */
const heldForVsCode = new Set();
/** Events going to VS Code. @type {WeakSet<Event>} */
const toVsCode = new WeakSet();
// Keys that move focus to the workbench (the Command Palette, Ctrl+Tab) are released there.
window.addEventListener("blur", () => {
	armed = false;
	heldForVsCode.clear();
});

/** @param {KeySpec} spec @param {KeyboardEvent} e */
const matches = (spec, e) => spec.code === e.code && spec.ctrl === e.ctrlKey && spec.shift === e.shiftKey && spec.alt === e.altKey && spec.meta === e.metaKey;

/** @param {KeyboardEvent} e */
function goesToVsCode(e) {
	if (e.type === "keyup") return heldForVsCode.delete(e.code);
	if (armed) {
		if (!MODIFIERS.has(e.key)) armed = false;
	} else {
		const chord = chords.find((c) => matches(c[0], e));
		if (!chord) return false;
		armed = chord.length > 1;
	}
	heldForVsCode.add(e.code);
	return true;
}

/** @param {Event} e @param {string} key @param {unknown} value */
const override = (e, key, value) => Object.defineProperty(e, key, { value, configurable: true });
// Tern's web build reads modifiers as on a Mac. On a Mac that is right; elsewhere see below.
const pc = !/Mac|iPhone|iPad|iPod/.test(navigator.platform);
/** Ctrl and `letter` alone, by the US key where the layout has no Latin letters. @param {KeyboardEvent} e @param {string} letter */
const isCtrl = (e, letter) =>
	e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && (/^[ -~]$/.test(e.key) ? e.key.toLowerCase() === letter : e.code === `Key${letter.toUpperCase()}`);

/** Tern answered the last `copy` event with text. */
let fieldCopied = false;
// On the window, after Tern's own listener on the document.
window.addEventListener("copy", (e) => (fieldCopied = e.defaultPrevented));

/**
 * A PC's Ctrl+C that Tern got as its own copy chord. Tern takes the key when it copied; when nothing
 * is selected, the key goes to omp. @param {KeyboardEvent} e
 */
function copyOrInterrupt(e) {
	if (e.defaultPrevented) return;
	e.preventDefault();
	// Tern's text fields, such as its find bar, copy on the browser's copy event instead.
	fieldCopied = false;
	document.execCommand("copy");
	if (fieldCopied) return;
	// Again as Ctrl+C in Tern's reading, so Tern sends it after the keys typed before it.
	e.target?.dispatchEvent(new KeyboardEvent("keydown", { key: e.key, code: e.code, metaKey: true, repeat: e.repeat, cancelable: true }));
}

for (const type of ["keydown", "keyup"]) {
	// Capture on the window runs before Tern's listeners on the canvas and its text field.
	window.addEventListener(
		type,
		(event) => {
			const e = /** @type {KeyboardEvent} */ (event);
			if (goesToVsCode(e)) {
				toVsCode.add(e);
				// Tern leaves keys that belong to an input method alone; the event stays trusted for VS Code.
				override(e, "isComposing", true);
				return;
			}
			// Tern's web build reads modifiers as on a Mac, so a PC's Ctrl arrives as Cmd and no Ctrl
			// chord reaches omp. It reads the Windows key as Ctrl: report Ctrl as that. AltGr (Ctrl+Alt
			// on Windows) types characters, Ctrl+V must stay Ctrl+V so the browser fires its paste, and
			// Ctrl+C is Tern's copy chord as it is (copyOrInterrupt).
			if (pc && e.ctrlKey && !e.metaKey && !isCtrl(e, "v") && !isCtrl(e, "c") && !e.getModifierState("AltGraph")) {
				override(e, "ctrlKey", false);
				override(e, "metaKey", true);
			}
		},
		true,
	);
	// VS Code's wrapper listens on the window; stopping the key below it keeps it from the workbench.
	document.addEventListener(type, (event) => {
		const e = /** @type {KeyboardEvent} */ (event);
		if (toVsCode.has(e)) return;
		e.stopPropagation();
		if (pc && type === "keydown" && isCtrl(e, "c")) copyOrInterrupt(e);
	});
}

// ---- Input to omp ----

/** @type {Uint8Array[]} */
const outbox = [];
let queued = false;
/** @param {Uint8Array} bytes */
function send(bytes) {
	outbox.push(bytes);
	if (queued) return;
	queued = true;
	queueMicrotask(() => {
		queued = false;
		const data = new Uint8Array(outbox.reduce((n, b) => n + b.length, 0));
		let at = 0;
		for (const b of outbox) {
			data.set(b, at);
			at += b.length;
		}
		outbox.length = 0;
		post({ type: "input", data });
	});
}

// A paste without text (a picture): Tern would paste nothing. omp reads the clipboard itself when a
// bracketed paste arrives empty, as it does from a VS Code terminal.
window.addEventListener(
	"paste",
	(e) => {
		if (!surface || e.clipboardData?.getData("text/plain")) return;
		e.preventDefault();
		e.stopImmediatePropagation();
		send(new TextEncoder().encode("\x1b[200~\x1b[201~"));
	},
	true,
);

// ---- Renderer ----

/** @param {{ glue: string, wasm: string, theme: string, chords: KeySpec[][], chatWidth: string }} m */
async function start(m) {
	chords = m.chords;
	chatWidth = m.chatWidth;
	if (surface || starting) return;
	starting = true;
	showStatus("Starting Tern…");
	try {
		const nav = /** @type {any} */ (navigator);
		if (!nav.gpu) {
			fail("This VS Code gives webviews no WebGPU, which Tern's renderer needs.");
			return;
		}
		const adapter = await nav.gpu.requestAdapter();
		if (!adapter) {
			fail("WebGPU found no graphics adapter here, so Tern's renderer cannot draw. Remote desktops and disabled GPU acceleration can cause this.");
			return;
		}
		const { default: init, mountSurface } = await import(m.glue);
		await init({ module_or_path: m.wasm });
		canvas.addEventListener("stencil-crash", (e) => fail(`Tern stopped after an error: ${/** @type {CustomEvent} */ (e).detail}`));
		const width = chatWidth;
		surface = await mountSurface(canvas, {
			theme: m.theme,
			chatWidth: width,
			onWrite: send,
			onResize: (/** @type {number} */ cols, /** @type {number} */ rows) => post({ type: "resize", cols, rows }),
			onOpenUrl: (/** @type {string} */ url) => post({ type: "openUrl", url }),
		});
		// The setting changed while Tern mounted.
		if (chatWidth !== width) surface.setChatWidth(chatWidth);
		status.className = "";
		focus();
	} catch (err) {
		fail(`Tern's renderer could not start: ${err instanceof Error ? err.message : String(err)}`);
	} finally {
		starting = false;
	}
}

window.addEventListener("message", (e) => {
	const m = e.data;
	switch (m?.type) {
		case "start":
			void start(m);
			break;
		case "output":
			surface?.feedRaw(m.data);
			break;
		case "theme":
			surface?.setTheme(m.theme);
			break;
		case "keys":
			chords = m.chords;
			break;
		case "chatWidth":
			chatWidth = m.chatWidth;
			surface?.setChatWidth(chatWidth);
			break;
		case "focus":
			focus();
			break;
		case "exited":
			showStatus(m.message, { banner: true });
			break;
		case "failed":
			showStatus(m.message, { error: true, offer: true });
			break;
	}
});

post({ type: "ready" });
