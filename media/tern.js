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
const reopen = /** @type {HTMLButtonElement} */ (status.querySelector(".reopen"));
reopen.addEventListener("click", () => post({ type: "reopen" }));
const restart = /** @type {HTMLButtonElement} */ (status.querySelector(".restart"));
restart.addEventListener("click", () => {
	showStatus("Restarting VS Code's graphics. This tab draws again once they are back, which can take two minutes.", { error: true, offer: true });
	post({ type: "restartGraphics" });
});

/** `banner`: a bar at the bottom that leaves the last output readable. `gpu`: offer to restart VS Code's graphics. @param {string} text @param {{ error?: boolean, offer?: boolean, gpu?: boolean, banner?: boolean }} [how] */
function showStatus(text, how = {}) {
	statusText.textContent = text;
	status.className = ["shown", how.error ? "error" : "", how.offer ? "offer" : "", how.gpu ? "gpu" : "", how.banner ? "banner" : ""].join(" ");
	if (how.gpu) restart.focus();
	else if (how.offer) reopen.focus();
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

/** How Tern shows omp's chat, from the settings under `omp.tern.`. @typedef {{ chatWidth: string, chatStyle: string, foldWork: boolean, foldThinking: boolean }} Chat */
/** What the settings say. @type {Chat} */
let chat;
/** What the surface shows. @type {Chat} */
let shownChat;
function applyChat() {
	if (!surface) return;
	if (chat.chatWidth !== shownChat.chatWidth) surface.setChatWidth(chat.chatWidth);
	if (chat.chatStyle !== shownChat.chatStyle) surface.setChatStyle(chat.chatStyle);
	if (chat.foldWork !== shownChat.foldWork) surface.setFoldWork(chat.foldWork);
	if (chat.foldThinking !== shownChat.foldThinking) surface.setFoldThinking(chat.foldThinking);
	shownChat = chat;
}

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
const postFocused = (/** @type {boolean} */ focused) => post({ type: "focused", focused });
window.addEventListener("focus", () => {
	focus();
	postFocused(true);
});
window.addEventListener("blur", () => postFocused(false));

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

// ---- Renderer ----

/** omp's output while Tern mounts; undefined before that, when output is dropped. @type {Uint8Array[] | undefined} */
let early;

const ADAPTER_RETRY_MS = 3000;
const NO_ADAPTER =
	"WebGPU found no graphics adapter, so Tern cannot draw this session.\n\n" +
	"After a graphics driver reset, VS Code's graphics can stay broken until they restart. Every VS Code window then redraws once; sessions keep running. " +
	"Remote desktops and disabled GPU acceleration can cause this too.";

/** Waits for a graphics adapter. Without one it says so and keeps looking: one can come back. @param {any} gpu */
async function waitForAdapter(gpu) {
	if (await gpu.requestAdapter()) return;
	post({ type: "noAdapter" });
	showStatus(NO_ADAPTER, { error: true, offer: true, gpu: true });
	do await new Promise((resolve) => setTimeout(resolve, ADAPTER_RETRY_MS));
	while (!(await gpu.requestAdapter()));
	showStatus("Starting Tern…");
}

/**
 * Tells the host when the graphics device Tern draws with is gone, after a driver reset or the end of VS
 * Code's graphics process. Tern goes blank then and reports nothing. The host loads this page again.
 */
function watchDevices() {
	const proto = /** @type {any} */ (window).GPUAdapter.prototype;
	const requestDevice = proto.requestDevice;
	proto.requestDevice = async function (/** @type {any[]} */ ...args) {
		const device = await requestDevice.apply(this, args);
		void device.lost.then((/** @type {{ reason: string, message: string }} */ info) => {
			if (info.reason === "destroyed") return; // Tern let go of it itself.
			showStatus("The graphics device was lost. Starting Tern again…", { error: true });
			post({ type: "lost", message: info.message });
		});
		return device;
	};
}

const SLOW_MS = 8000;

/** Logs how far a page got that has not drawn after 8 s. Returns what tells it the next step, and the end with none. */
function watchStart() {
	let step = "looking for a graphics adapter";
	let frame = false;
	requestAnimationFrame(() => (frame = true));
	const timer = setTimeout(
		() => post({ type: "log", text: `Tern has not drawn after ${SLOW_MS / 1000} s: ${step}; page ${document.visibilityState}, ${frame ? "gets" : "gets no"} animation frames` }),
		SLOW_MS,
	);
	return (/** @type {string} */ next = "") => {
		step = next;
		if (!next) clearTimeout(timer);
	};
}

/** @param {{ glue: string, wasm: string, theme: string, chords: KeySpec[][], chat: Chat }} m */
async function start(m) {
	chords = m.chords;
	chat = m.chat;
	if (surface || starting) return;
	starting = true;
	showStatus("Starting Tern…");
	const reached = watchStart();
	try {
		const nav = /** @type {any} */ (navigator);
		if (!nav.gpu) {
			reached();
			fail("This VS Code gives webviews no WebGPU, which Tern's renderer needs.");
			return;
		}
		await waitForAdapter(nav.gpu);
		watchDevices();
		early = [];
		post({ type: "mounting" });
		reached("loading the renderer");
		const { default: init, mountSurface } = await import(m.glue);
		await init({ module_or_path: m.wasm });
		reached("mounting");
		canvas.addEventListener("stencil-crash", (e) => fail(`Tern stopped after an error: ${/** @type {CustomEvent} */ (e).detail}`));
		shownChat = chat;
		surface = await mountSurface(canvas, {
			theme: m.theme,
			...shownChat,
			onWrite: send,
			onResize: (/** @type {number} */ cols, /** @type {number} */ rows) => {
				reached();
				post({ type: "resize", cols, rows });
			},
			onOpenUrl: (/** @type {string} */ url) => post({ type: "openUrl", url }),
		});
		// The settings changed while Tern mounted.
		applyChat();
		for (const data of early) surface.feedRaw(data);
		early = undefined;
		status.className = "";
		focus();
		post({ type: "mounted" });
	} catch (err) {
		reached();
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
			if (surface) surface.feedRaw(m.data);
			else early?.push(m.data);
			break;
		case "theme":
			surface?.setTheme(m.theme);
			break;
		case "keys":
			chords = m.chords;
			break;
		case "chat":
			chat = m.chat;
			applyChat();
			break;
		case "focus":
			focus();
			break;
		case "graphicsNotRestarted":
			showStatus(`A restart of the graphics cannot help: ${m.reason}.\n\nQuit VS Code and start it again, or go on in a terminal.`, { error: true, offer: true });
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
postFocused(document.hasFocus());
