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
			if (e.target instanceof Node && notesBar.contains(e.target)) return;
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

// ---- Embeds ----

// omp asks Tern for a live page for every `<iframe>` of a reply. Tern's web build has no web views: it only draws
// a box with "Loading…". So this page puts a frame over that box. Tern mirrors what it draws in transparent
// elements for screen readers, and those tell where the box is and what lies over it. The host gives every embed a
// caption of its own (src/embeds.ts), by which its box is found, and serves local files, whose `file:` address no
// webview can load.

/**
 * `spot`: where Tern last said it is. `at`: where it shows now, and what covers it there. `chat`: the wheel scrolls the chat and a click only
 * gives it the keyboard, until it has it.
 * `own`: a page of media/embed/.
 * @typedef {{ name: string, id: number, url: string, frame: HTMLIFrameElement, own: boolean, media: boolean, sound: boolean, chat: boolean, playing: boolean, t: number, spot?: Spot, at?: { box: DOMRect, holes: DOMRect[] } }} Embed
 */
/** `whole`: the box. `bounds`: the part of the page it can show in. `covers`: what Tern draws over the chat. @typedef {{ whole: DOMRect, bounds: DOMRect, covers: DOMRect[] }} Spot */
/** The address of each embed by its caption, from the host. @type {Map<string, string>} */
const addresses = new Map();
/** The embeds with a frame, by caption, the one shown last at the end. @type {Map<string, Embed>} */
const embeds = new Map();
/** Where the user stopped, by address. @type {Map<string, number>} */
const stoppedAt = new Map();
/** Frames kept at once. Hidden ones over this end, and load again when they show. */
const MAX_FRAMES = 6;
let embedIds = 0;

const stage = /** @type {HTMLElement} */ (document.getElementById("stage"));
const layer = /** @type {HTMLElement} */ (document.getElementById("embeds"));
const dock = /** @type {HTMLElement} */ (document.getElementById("dock"));
/** The embed that plays in the corner. @type {Embed | undefined} */
let docked;
/** The embed that fills the tab. @type {Embed | undefined} */
let big;

const pause = (/** @type {Embed} */ embed) => embed.frame.contentWindow?.postMessage({ omp: "pause" }, "*");
/** @type {HTMLElement} */ (dock.querySelector("button")).addEventListener("click", () => {
	if (docked) {
		pause(docked);
		docked.playing = false;
	}
	showEmbeds();
	focus();
});

const themeColor = (/** @type {string} */ name) => getComputedStyle(document.documentElement).getPropertyValue(`--vscode-${name}`).trim();

/** @param {string} name @param {string} url @returns {Embed} */
function openEmbed(name, url) {
	for (const old of [...embeds.values()]) {
		if (embeds.size < MAX_FRAMES) break;
		if (old.at || old.playing || old === big) continue;
		if (old.media) stoppedAt.set(old.url, old.t);
		old.frame.remove();
		embeds.delete(old.name);
	}
	const frame = document.createElement("iframe");
	frame.title = name;
	frame.allow = "autoplay; clipboard-write";
	frame.referrerPolicy = "no-referrer";
	const local = /^file:/i.test(url);
	const embed = { name, id: ++embedIds, url, frame, own: false, media: false, sound: false, chat: !local, playing: false, t: 0 };
	// A local page gets an origin of its own, so it reaches neither this page nor other embeds. A web page keeps
	// the origin it has, which is not ours.
	frame.setAttribute("sandbox", local ? "allow-scripts allow-forms" : "allow-scripts allow-forms allow-same-origin");
	layer.append(frame);
	if (local) {
		const theme = {
			scheme: /vscode-(high-contrast-)?light/.test(document.body.className) ? "light" : "dark",
			bg: themeColor("editor-background"),
			fg: themeColor("editor-foreground"),
			border: themeColor("editorWidget-border"),
			accent: themeColor("focusBorder"),
			hover: themeColor("toolbar-hoverBackground"),
		};
		post({ type: "embed", id: embed.id, url, theme });
	} else frame.src = url;
	return embed;
}

/** The host serves a local embed. @param {{ id: number, src: string, media: boolean, sound: boolean, own: boolean }} m */
function embedServed(m) {
	const embed = [...embeds.values()].find((e) => e.id === m.id);
	if (!embed) return;
	embed.media = m.media;
	embed.sound = m.sound;
	embed.own = m.own;
	const t = stoppedAt.get(embed.url);
	embed.frame.src = m.src + (t ? `#t=${t.toFixed(2)}` : (/#.*$/s.exec(embed.url)?.[0] ?? ""));
}

/** @param {DOMRect} a @param {DOMRect} b */
function overlap(a, b) {
	const x = Math.max(a.left, b.left);
	const y = Math.max(a.top, b.top);
	return new DOMRect(x, y, Math.max(0, Math.min(a.right, b.right) - x), Math.max(0, Math.min(a.bottom, b.bottom) - y));
}

/** Where a box is, and what Tern draws over it: elements after it, or after what holds it. @param {Element} el @returns {Spot} */
function spotOf(el) {
	const page = stage.getBoundingClientRect();
	/** @type {DOMRect[]} */
	const covers = [];
	/** What holds the box, from the inside out. @type {DOMRect[]} */
	const holders = [];
	const cover = (/** @type {Element} */ over, /** @type {DOMRect} */ under) => {
		const rect = over.getBoundingClientRect();
		// A layer for menus and dialogs spans the window and is empty most of the time.
		if (rect.width >= page.width && rect.height >= page.height && [null, "group"].includes(over.getAttribute("role"))) for (const child of over.children) cover(child, under);
		// What only follows in the chat, such as the next paragraph, lies beside it and scrolls with it.
		else if (overlap(rect, under).width && overlap(rect, under).height) covers.push(rect);
	};
	for (let at = el; at.parentElement && at.parentElement !== stage; at = at.parentElement) {
		const rect = at.getBoundingClientRect();
		if (at !== el) holders.push(rect);
		for (let next = at.nextElementSibling; next; next = next.nextElementSibling) cover(next, rect);
	}
	// Down to what scrolls: it sticks out of what holds it, or is a part of the chat.
	let bounds = page;
	for (const rect of holders.reverse()) {
		if (rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1 || rect.height < page.height / 2) break;
		bounds = rect;
	}
	return { whole: el.getBoundingClientRect(), bounds, covers };
}

/** How far the chat has scrolled since Tern last said where the boxes are. */
let scrolled = 0;

/** Puts an embed's frame where its box is now. @param {Embed} embed @param {Spot} spot */
function placeEmbed(embed, spot) {
	const whole = new DOMRect(spot.whole.left, spot.whole.top + scrolled, spot.whole.width, spot.whole.height);
	const box = overlap(whole, spot.bounds);
	const holes = spot.covers.map((c) => overlap(c, box)).filter((h) => h.width > 0 && h.height > 0);
	const parts = cut(box, holes);
	const shows = parts.reduce((sum, p) => sum + p.width * p.height, 0) / (whole.width * whole.height);
	// Mostly scrolled away counts as gone for one that plays.
	embed.at = shows > (embed.playing ? 0.25 : 0) ? { box, holes } : undefined;
	if (!embed.at) return;
	const { style } = embed.frame;
	style.left = `${whole.left}px`;
	style.top = `${whole.top}px`;
	style.width = `${whole.width}px`;
	style.height = `${whole.height}px`;
	style.clipPath = shows < 0.999 ? `path("${parts.map((r) => `M${r.left - whole.left} ${r.top - whole.top}h${r.width}v${r.height}h${-r.width}z`).join("")}")` : "";
}

/** Shows every embed in its place, or in the corner when it plays out of sight. */
function showEmbeds() {
	for (const embed of embeds.values()) {
		if (embed.spot) placeEmbed(embed, embed.spot);
		else embed.at = undefined;
	}
	const plays = [...embeds.values()].find((e) => e.playing && !e.at && e !== big);
	if (docked !== plays) {
		docked = plays;
		dock.hidden = !plays;
		/** @type {HTMLElement} */ (dock.querySelector("span")).textContent = plays?.name ?? "";
	}
	for (const embed of embeds.values()) {
		// Only styles change: a frame put elsewhere in the page would load again.
		embed.frame.className = embed === big ? "big" : embed.at ? (embed.chat ? "chat" : "") : embed === docked ? `docked${embed.sound ? " sound" : ""}` : "gone";
		if (!embed.at || embed === big) embed.frame.style.clipPath = "";
	}
}

/** Reads from Tern's mirror where the boxes of embeds are. @param {boolean} [settled] nothing has moved for a while */
function findEmbeds(settled = false) {
	if (!addresses.size) return;
	/** @type {Map<string, Spot>} */
	const spots = new Map();
	for (const button of stage.querySelectorAll('[role="button"][aria-label]')) {
		// Its caption follows the box, and its label ends with the caption in every language.
		const name = button.nextElementSibling?.textContent ?? "";
		if (addresses.has(name) && button.getAttribute("aria-label")?.endsWith(name)) spots.set(name, spotOf(button));
	}
	// While the chat moves, the mirror is a step behind what Tern draws, and the strip knows better, but for the
	// parts of a pixel it rounds.
	const [name, known] = [...embeds].find(([n, e]) => e.spot && spots.has(n)) ?? [];
	const spot = name !== undefined && spots.get(name);
	const off = known?.spot && spot ? known.spot.whole.top + scrolled - spot.whole.top : 0;
	const moving = performance.now() - movedAt < STILL_MS;
	if (moving && !lost && Math.abs(off) >= ROUNDING) scrolled = off;
	else {
		scrolled = 0;
		// The last strip shows this position too, unless the mirror is the first to see a movement.
		if (lastStrip && spot) {
			if (lost || settled) Object.assign(lastStrip, { name, at: spot.whole.top });
			else if (moving) lastStrip.at -= off;
		}
		lost = false;
	}
	for (const embed of embeds.values()) embed.spot = undefined;
	for (const [name, spot] of spots) {
		const top = spot.whole.top + scrolled;
		if (top >= spot.bounds.bottom || top + spot.whole.height <= spot.bounds.top) continue;
		const embed = embeds.get(name) ?? openEmbed(name, /** @type {string} */ (addresses.get(name)));
		embed.spot = spot;
		embeds.delete(name);
		embeds.set(name, embed);
	}
	layer.classList.toggle("lost", lost);
	showEmbeds();
}

// ---- Scrolling ----

// Tern updates its mirror only four times a second while the user scrolls, so frames would trail the text. In
// between, a strip of what Tern has drawn tells how far the chat moved: the shift that makes it match the last one.

const STRIPS = 2;
/** Width of a strip in the page, and in the copy. */
const STRIP = 64;
const COLUMNS = 4;
const MAX_SHIFT = 400;
/** The strip is read for this long after the last input or movement. */
const WATCH_MS = 600;
const copy = new OffscreenCanvas(STRIPS * COLUMNS, 1);
const copied = /** @type {OffscreenCanvasRenderingContext2D} */ (copy.getContext("2d", { willReadFrequently: true }));
/** @type {ReturnType<typeof readStrip>} */
let lastStrip;
let movedAt = -Infinity;
/** The mirror is right again this long after the last movement. */
const STILL_MS = 400;
/** The strip can be this far off after many small movements. */
const ROUNDING = 8;
/** The strip matched nothing, so only the mirror knows where the chat is. */
let lost = false;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let stillTimer;
let watchedUntil = -Infinity;
/** Reads the strip from now on, first as it is before the input moves anything. */
function watchScroll() {
	if (performance.now() > watchedUntil && embeds.size) lastStrip = readStrip() ?? lastStrip;
	watchedUntil = performance.now() + WATCH_MS;
}
for (const type of ["wheel", "keydown", "pointerdown", "pointermove"]) {
	window.addEventListener(type, (e) => {
		if (type !== "pointermove" || /** @type {PointerEvent} */ (e).buttons) watchScroll();
	}, { capture: true, passive: true });
}

/** How far `now` moved against `last`, both `rows` high; undefined when they show different things. @param {Int16Array} now @param {Int16Array} last @param {number} rows */
function shiftOf(now, last, rows) {
	const width = STRIPS * COLUMNS;
	/** The mean difference of a shift, given up above `limit`. */
	const difference = (/** @type {number} */ by, /** @type {number} */ limit) => {
		const from = Math.max(0, by);
		const to = Math.min(rows, rows + by);
		const most = limit * (to - from) * width;
		let sum = 0;
		for (let y = from; y < to; y++) {
			for (let n = y * width, m = (y - by) * width, end = n + width; n < end; n++, m++) sum += Math.abs(now[n] - last[m]);
			if (sum > most) return Infinity;
		}
		return sum / ((to - from) * width);
	};
	let least = difference(0, Infinity);
	if (least < 0.05) return 0;
	let best = 0;
	const still = least;
	const most = Math.min(MAX_SHIFT, rows >> 1);
	for (let n = 1; n <= most; n++) {
		for (const by of [n, -n]) {
			const d = difference(by, least);
			if (d < least) [least, best] = [d, by];
		}
		if (least < 0.05) break;
	}
	// Some rows change on their own, such as a spinner; a wrong shift fits nowhere.
	return least < Math.max(3, still / 4) ? best : undefined;
}

/** What Tern shows where the chat is, as rows of brightness, with where an embed was then. Undefined when that cannot be read now. */
function readStrip() {
	const { name, spot } = [...embeds.values()].find((e) => e.spot) ?? {};
	if (!spot) return undefined;
	const { bounds, whole } = spot;
	// Above the input box and other bars over the whole width.
	const bottom = Math.min(bounds.bottom, ...spot.covers.filter((c) => c.width > bounds.width * 0.9 && c.top > bounds.top).map((c) => c.top));
	const top = Math.ceil(bounds.top);
	const rows = Math.floor(bottom) - top;
	if (rows < 80) return undefined;
	const scale = canvas.width / canvas.clientWidth;
	if (copy.height !== rows) copy.height = rows;
	for (let n = 0; n < STRIPS; n++) copied.drawImage(canvas, (whole.left + (n * (whole.width - STRIP)) / STRIPS) * scale, top * scale, STRIP * scale, rows * scale, n * COLUMNS, 0, COLUMNS, rows);
	const pixels = copied.getImageData(0, 0, copy.width, rows).data;
	const light = new Int16Array(copy.width * rows);
	for (let n = 0; n < light.length; n++) light[n] = pixels[n * 4] + pixels[n * 4 + 1] + pixels[n * 4 + 2];
	// Blank when Tern's callback drew nothing in this frame.
	return light.some(Boolean) ? { name, at: whole.top + scrolled, top, left: whole.left, rows, light } : undefined;
}

/** After Tern drew: moves the frames as far as the chat moved. */
function followScroll() {
	if (performance.now() > watchedUntil) return;
	const now = readStrip();
	if (!now) return;
	const last = lastStrip;
	lastStrip = now;
	if (!last || last.left !== now.left) return;
	const spot = embeds.get(last.name ?? "")?.spot;
	// The part of the page both show.
	const top = Math.max(now.top, last.top);
	const rows = Math.min(now.top + now.rows, last.top + last.rows) - top;
	const width = STRIPS * COLUMNS;
	const by = spot && shiftOf(now.light.subarray((top - now.top) * width), last.light.subarray((top - last.top) * width), rows);
	const before = scrolled;
	if (by !== undefined && spot) {
		scrolled = last.at + by - spot.whole.top;
		now.name = last.name;
		now.at = last.at + by;
	}
	if (by !== undefined && scrolled === before) return;
	movedAt = performance.now();
	watchScroll();
	// A jump to another part of the chat: out of sight until the mirror says where everything is.
	if (by === undefined) {
		lost = true;
		layer.classList.add("lost");
	}
	clearTimeout(stillTimer);
	stillTimer = setTimeout(findEmbeds, STILL_MS + 50, true);
	showEmbeds();
}

// Tern draws in its animation frame callback, and the canvas can be read until that frame is shown.
const animationFrame = window.requestAnimationFrame;
window.requestAnimationFrame = (callback) =>
	animationFrame((time) => {
		callback(time);
		if (embeds.size) followScroll();
	});

/** `box` without `holes`, as rectangles. @param {DOMRect} box @param {DOMRect[]} holes */
function cut(box, holes) {
	let parts = [box];
	for (const h of holes) {
		parts = parts.flatMap((p) => {
			const o = overlap(p, h);
			if (!o.width || !o.height) return [p];
			return [
				new DOMRect(p.left, p.top, p.width, o.top - p.top),
				new DOMRect(p.left, o.bottom, p.width, p.bottom - o.bottom),
				new DOMRect(p.left, o.top, o.left - p.left, o.height),
				new DOMRect(o.right, o.top, p.right - o.right, o.height),
			].filter((r) => r.width > 0 && r.height > 0);
		});
	}
	return parts;
}

new MutationObserver(() => findEmbeds()).observe(stage, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "aria-label"] });
window.addEventListener("resize", () => findEmbeds());

/** Fills the tab with an embed, or puts it back. @param {Embed | undefined} embed */
function enlarge(embed) {
	const before = big;
	big = embed;
	for (const e of new Set([before, embed])) e?.frame.contentWindow?.postMessage({ omp: "big", on: e === big }, "*");
	showEmbeds();
}

// ---- Notes ----

// Notes and picks the user made on embeds wait in a bar under the chat until his next message takes them along. The
// host keeps them (src/notes.ts); this page shows them.

/** @typedef {{ id: number, kind: "note" | "pick", where: string, text: string }} Note */
/** @type {Note[]} */
let notes = [];
const notesBar = /** @type {HTMLElement} */ (document.getElementById("notes"));
const notesToggle = /** @type {HTMLButtonElement} */ (notesBar.querySelector(".toggle"));
const notesSend = /** @type {HTMLButtonElement} */ (notesBar.querySelector(".send"));
const notesList = /** @type {HTMLElement} */ (notesBar.querySelector("ul"));
/** The row of each note in the list. @type {Map<number, HTMLElement>} */
const noteRows = new Map();

/** @param {boolean} open */
function openNotes(open) {
	notesList.hidden = !open;
	notesToggle.ariaExpanded = String(open);
}
function leaveNotes() {
	/** @type {HTMLElement | null} */ (document.activeElement)?.blur();
	focus();
}

/** @param {Note} note */
function noteRow(note) {
	const row = document.createElement("li");
	row.className = note.kind;
	const where = document.createElement("span");
	// The end of a long path says more than its start, so the style cuts it there, as in text from right to left. The marks
	// keep the order of what it says.
	where.textContent = `\u2066${note.kind === "pick" ? `Pick: ${note.where}` : note.where}\u2069`;
	where.title = note.where;
	const remove = document.createElement("button");
	remove.type = "button";
	remove.textContent = "✕";
	remove.title = remove.ariaLabel = note.kind === "pick" ? "Take this pick back" : "Delete this note";
	remove.addEventListener("click", () => post({ type: "removeNote", id: note.id }));
	row.append(remove, where);
	if (note.kind === "note") {
		const field = document.createElement("input");
		field.type = "text";
		field.maxLength = 1500;
		field.placeholder = "No text";
		field.ariaLabel = `Note, ${note.where}`;
		field.addEventListener("change", () => post({ type: "editNote", id: note.id, text: field.value }));
		row.append(field);
	}
	return row;
}

/** Tells an embed which pictures are picked. @param {Embed} embed */
const tellPicks = (embed) => embed.frame.contentWindow?.postMessage({ omp: "picks", names: notes.filter((n) => n.kind === "pick").map((n) => n.where) }, "*");

/** The notes that wait, from the host. @param {{ notes: Note[], state: "waiting" | "sending" | "refused" }} m */
function showNotes(m) {
	notes = m.notes;
	for (const [id, row] of noteRows) {
		if (notes.some((n) => n.id === id)) continue;
		row.remove();
		noteRows.delete(id);
	}
	for (const note of notes) {
		const row = noteRows.get(note.id) ?? noteRow(note);
		if (!noteRows.has(note.id)) notesList.append(row);
		noteRows.set(note.id, row);
		const field = row.querySelector("input");
		if (field && field !== document.activeElement) field.value = note.text;
	}
	const picks = notes.filter((n) => n.kind === "pick").length;
	const count = (/** @type {number} */ n, /** @type {string} */ what) => (n ? [`${n} ${what}${n > 1 ? "s" : ""}`] : []);
	const what = [...count(notes.length - picks, "note"), ...count(picks, "pick")].join(" and ");
	notesToggle.textContent =
		m.state === "sending" ? `Sending ${what}…` : m.state === "refused" ? `omp did not take ${what}. Send a message to take them along.` : `${what} ${notes.length > 1 ? "go" : "goes"} with your next message`;
	notesSend.disabled = m.state === "sending";
	const had = notesBar.contains(document.activeElement);
	notesBar.hidden = !notes.length;
	document.body.classList.toggle("noted", notes.length > 0);
	if (!notes.length) {
		openNotes(false);
		if (had) leaveNotes();
	}
	for (const embed of embeds.values()) if (embed.own) tellPicks(embed);
}

notesToggle.addEventListener("click", () => openNotes(notesList.hidden === true));
notesSend.addEventListener("click", () => {
	post({ type: "sendNotes" });
	openNotes(false);
	leaveNotes();
});
notesBar.addEventListener("keydown", (e) => {
	if (e.key === "Enter" && e.target instanceof HTMLInputElement) leaveNotes();
	if (e.key === "Escape") {
		openNotes(false);
		leaveNotes();
	}
});
// Its keys and clicks are not Tern's, and VS Code's wrapper would paste a second time.
for (const type of ["keydown", "keyup", "beforeinput", "input", "copy", "cut", "paste", "pointerdown", "mousedown", "pointerup", "mouseup", "click", "wheel"]) {
	notesBar.addEventListener(type, (e) => {
		if (!toVsCode.has(e)) e.stopPropagation();
	});
}

/** A message from a frame: one of our pages (media/embed/). @param {Embed} embed @param {any} m */
function fromEmbed(embed, m) {
	if (m?.omp === "leave") {
		if (embed === big) return enlarge(undefined);
		canvas.focus();
		focus();
	} else if (m?.omp === "big" && embed.own) {
		enlarge(embed === big ? undefined : embed);
	} else if (m?.omp === "note" && embed.own) {
		post({ type: "note", where: String(m.where), text: String(m.text) });
	} else if (m?.omp === "pick" && embed.own) {
		post({ type: "pick", name: String(m.name), on: m.on === true });
	} else if (m?.omp === "picks" && embed.own) {
		tellPicks(embed);
	} else if (m?.omp === "wheel") {
		if (embed === big) return;
		const at = embed.frame.getBoundingClientRect();
		canvas.dispatchEvent(new WheelEvent("wheel", { deltaX: Number(m.dx) || 0, deltaY: Number(m.dy) || 0, deltaMode: Number(m.mode) || 0, shiftKey: m.shift === true, clientX: at.left + (Number(m.x) || 0), clientY: at.top + (Number(m.y) || 0), bubbles: true, cancelable: true }));
	} else if (m?.omp === "media" && embed.media) {
		const starts = m.state === "playing" && !embed.playing;
		embed.playing = m.state === "playing";
		embed.t = m.state === "ended" ? 0 : Number(m.t) || 0;
		if (starts) for (const other of embeds.values()) if (other !== embed && other.playing) pause(other);
		if (starts || embed === docked) showEmbeds();
	}
}

/** The web page at a point that has not got the keyboard. @param {MouseEvent} e */
const chatPageAt = (e) =>
	e.target instanceof HTMLIFrameElement
		? undefined
		: [...embeds.values()].find((embed) => embed.chat && embed.at && [embed.at.box, ...embed.at.holes].every((r, n) => (e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom) === (n === 0)));
for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
	window.addEventListener(
		type,
		(event) => {
			const e = /** @type {MouseEvent} */ (event);
			const embed = chatPageAt(e);
			if (!embed) return;
			e.preventDefault();
			e.stopImmediatePropagation();
			if (type !== "click") return;
			embed.chat = false;
			embed.frame.className = "";
			embed.frame.focus();
		},
		true,
	);
}
// The chat has the keyboard again.
window.addEventListener("focus", () => {
	for (const embed of embeds.values()) if (!/^file:/i.test(embed.url)) embed.chat = true;
	showEmbeds();
});

const SLOW_MS = 8000;

/**
 * Logs how far a page got that has not drawn after 8 s, and how long each step took. Returns what tells it the next
 * step, and the end with none. `shown`: the page waited for its tab to show, which does not count.
 */
function watchStart(/** @type {boolean} */ shown) {
	let step = "looking for a graphics adapter";
	let frame = false;
	let since = performance.now();
	const opened = shown ? since : 0;
	// The page's own load and the wait for the host's `start` came before.
	const took = shown ? [] : [`waiting for the extension ${Math.round(since)} ms`];
	requestAnimationFrame(() => (frame = true));
	const timer = setTimeout(
		() => post({ type: "log", text: `Tern has not drawn after ${SLOW_MS / 1000} s: ${step}; page ${document.visibilityState}, ${frame ? "gets" : "gets no"} animation frames` }),
		SLOW_MS,
	);
	return (/** @type {string} */ next = "") => {
		if (!step) return;
		const now = performance.now();
		took.push(`${step} ${Math.round(now - since)} ms`);
		since = now;
		step = next;
		if (next) return;
		clearTimeout(timer);
		post({ type: "log", text: `Tern's page took ${Math.round(now - opened)} ms: ${took.join(", ")}` });
	};
}

/** `near`: a faster address of `wasm`. @param {{ glue: string, wasm: string, near?: string, shown: boolean, theme: string, chords: KeySpec[][], chat: Chat }} m */
async function start(m) {
	chords = m.chords;
	chat = m.chat;
	if (surface || starting) return;
	starting = true;
	showStatus("Starting Tern…");
	const reached = watchStart(m.shown);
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
		try {
			await init({ module_or_path: m.near ?? m.wasm });
		} catch (err) {
			if (!m.near) throw err;
			// Something on this computer keeps the page from it: a security program, a proxy.
			post({ type: "log", text: `Tern's module did not come from ${m.near} (${err}); loading it through VS Code` });
			await init({ module_or_path: m.wasm });
		}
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
	// Only the host may feed omp's output or load a renderer. A page in a frame can send messages too.
	const embed = [...embeds.values()].find((x) => x.frame.contentWindow === e.source);
	if (embed) return fromEmbed(embed, e.data);
	if (e.origin !== window.origin) return;
	const m = e.data;
	switch (m?.type) {
		case "start":
			void start(m);
			break;
		case "output":
			if (surface) surface.feedRaw(m.data);
			else early?.push(m.data);
			break;
		case "embeds":
			for (const [name, url] of m.addresses) addresses.set(name, url);
			break;
		case "embedServed":
			embedServed(m);
			break;
		case "notes":
			showNotes(m);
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
