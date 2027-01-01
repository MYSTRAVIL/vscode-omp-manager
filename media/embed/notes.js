// @ts-check
// Notes on what a page of ours shows, for player.js, compare.js and set.js: a Note button, a field for the text, and a
// spot or area marked on the picture. A note becomes a line in omp's input box; the user sends it.

/** What the files are called in a note. @type {string[]} */
const names = JSON.parse(document.body.dataset.names ?? "[]");
const quoted = (/** @type {string} */ name) => (/\s/.test(name) ? `"${name}"` : name);

/** `1:06.20` @param {number} s */
function timecode(s) {
	const hundredths = Math.round(s * 100);
	const two = (/** @type {number} */ n) => String(n).padStart(2, "0");
	const minutes = Math.floor(hundredths / 6000);
	return `${minutes >= 60 ? `${Math.floor(minutes / 60)}:${two(minutes % 60)}` : minutes}:${two(Math.floor(hundredths / 100) % 60)}.${two(hundredths % 100)}`;
}

/** The time and frame of a stopped video or sound. @param {number} t @param {number | null} [fps] */
const moment = (t, fps) => `at ${timecode(t)}${fps ? ` (frame ${Math.round(t * fps)})` : ""}`;

/** The time of the frame a video shows, which its clock can be ahead of. @param {HTMLMediaElement} media */
function frameTime(media) {
	/** @type {number | undefined} */
	let shown;
	if (media instanceof HTMLVideoElement) {
		const next = () =>
			media.requestVideoFrameCallback((_now, { mediaTime }) => {
				shown = mediaTime;
				next();
			});
		next();
	}
	return () => (shown !== undefined && Math.abs(shown - media.currentTime) < 0.5 ? shown : media.currentTime);
}

/** @param {Element} bar @param {string} label @param {string} title @param {() => void} act */
function addButton(bar, label, title, act) {
	const b = document.createElement("button");
	b.type = "button";
	b.textContent = label;
	b.title = title;
	b.addEventListener("click", act);
	bar.append(b);
	return b;
}

const flash = document.createElement("p");
flash.className = "flash";
flash.role = "status";
flash.hidden = true;
document.body.append(flash);
/** @type {ReturnType<typeof setTimeout> | undefined} */
let flashing;
/** @param {string} text @param {number} [ms] */
function tellUser(text, ms = 1800) {
	flash.textContent = text;
	flash.hidden = false;
	clearTimeout(flashing);
	flashing = setTimeout(() => (flash.hidden = true), ms);
}

/** Adds a line to the user's message. `open`: the user goes on with it there. @param {string} text @param {boolean} [open] */
const addLine = (text, open = false) => parent.postMessage({ omp: "note", text, open }, "*");
/** Whether the page fills the tab. */
let isBig = false;
window.addEventListener("message", (e) => {
	if (e.source !== parent) return;
	if (e.data?.omp === "noted") tellUser(e.data.ok ? "Added to your message" : "omp's input box is not free. Copied instead: paste it with Ctrl+V.", e.data.ok ? 1800 : 6000);
	if (e.data?.omp === "big") {
		isBig = e.data.on;
		document.body.classList.toggle("big", isBig);
	}
});
const enlarge = () => parent.postMessage({ omp: "big" }, "*");

/** Where the picture itself is in an `<img>` or `<video>` that keeps its shape. @param {HTMLImageElement | HTMLVideoElement} el */
function pictureIn(el) {
	const box = el.getBoundingClientRect();
	const width = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
	const height = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
	const scale = Math.min(box.width / width, box.height / height);
	return { width, height, scale, left: box.left + (box.width - width * scale) / 2, top: box.top + (box.height - height * scale) / 2 };
}

/**
 * Puts the buttons Note and Fill the tab into `bar`. `where`: the start of the note, for the picture that was marked or
 * for all. `at`: the picture under a point. `hold`: stops what plays, and returns what starts it again.
 * @param {{ bar: Element, where: (marked?: HTMLImageElement | HTMLVideoElement) => string, at?: (x: number) => HTMLImageElement | HTMLVideoElement, hold?: () => () => void }} how
 */
function takeNotes({ bar, where, at, hold }) {
	const form = document.createElement("form");
	form.className = "remark";
	form.hidden = true;
	const field = document.createElement("input");
	field.type = "text";
	field.placeholder = "Note";
	field.autocomplete = "off";
	field.maxLength = 1500;
	const layer = document.createElement("div");
	layer.className = "marks";
	layer.hidden = true;
	const spot = document.createElement("div");
	spot.className = "spot";
	layer.append(spot);
	document.body.append(layer, form);

	/** In pixels of the picture. @type {{ on: HTMLImageElement | HTMLVideoElement, x1: number, y1: number, x2: number, y2: number } | undefined} */
	let mark;
	let release = () => {};
	const isArea = () => {
		if (!mark) return false;
		const { scale } = pictureIn(mark.on);
		return Math.hypot(mark.x2 - mark.x1, mark.y2 - mark.y1) * scale > 6;
	};
	const draw = () => {
		spot.hidden = !mark;
		if (!mark) return;
		const p = pictureIn(mark.on);
		const area = isArea();
		spot.classList.toggle("area", area);
		spot.style.left = `${p.left + (area ? Math.min(mark.x1, mark.x2) : mark.x1) * p.scale}px`;
		spot.style.top = `${p.top + (area ? Math.min(mark.y1, mark.y2) : mark.y1) * p.scale}px`;
		spot.style.width = area ? `${Math.abs(mark.x2 - mark.x1) * p.scale}px` : "";
		spot.style.height = area ? `${Math.abs(mark.y2 - mark.y1) * p.scale}px` : "";
	};
	window.addEventListener("resize", draw);
	const markText = () => {
		if (!mark) return "";
		const { width, height } = pictureIn(mark.on);
		const xs = [mark.x1, mark.x2].sort((a, b) => a - b).map(Math.round);
		const ys = [mark.y1, mark.y2].sort((a, b) => a - b).map(Math.round);
		return isArea() ? `, area ${xs[0]},${ys[0]} to ${xs[1]},${ys[1]} in ${width}x${height}` : `, spot ${Math.round(mark.x1)},${Math.round(mark.y1)} in ${width}x${height}`;
	};

	const point = (/** @type {PointerEvent} */ e, /** @type {HTMLImageElement | HTMLVideoElement} */ on) => {
		const p = pictureIn(on);
		const within = (/** @type {number} */ v, /** @type {number} */ most) => Math.min(most, Math.max(0, v));
		return [within((e.clientX - p.left) / p.scale, p.width), within((e.clientY - p.top) / p.scale, p.height)];
	};
	layer.addEventListener("pointerdown", (e) => {
		// The field keeps the keyboard.
		e.preventDefault();
		const on = at?.(e.clientX);
		if (!on || !pictureIn(on).width) return;
		layer.setPointerCapture(e.pointerId);
		const [x, y] = point(e, on);
		mark = { on, x1: x, y1: y, x2: x, y2: y };
		draw();
	});
	layer.addEventListener("pointermove", (e) => {
		if (!mark || !layer.hasPointerCapture(e.pointerId)) return;
		[mark.x2, mark.y2] = point(e, mark.on);
		draw();
	});

	const open = () => {
		if (!form.hidden) return field.focus();
		release = hold?.() ?? (() => {});
		mark = undefined;
		draw();
		field.value = "";
		field.ariaLabel = `Note, ${where()}`;
		form.hidden = false;
		layer.hidden = !at;
		document.body.classList.add("noting");
		if (at) tellUser("Click or drag on the picture to mark a place", 4000);
		field.focus();
	};
	const close = () => {
		form.hidden = layer.hidden = true;
		flash.hidden = true;
		document.body.classList.remove("noting");
		// First: a video without its controls takes no keyboard.
		release();
		/** @type {HTMLElement | null} */ (document.querySelector("main, video, audio"))?.focus();
	};
	form.addEventListener("submit", (e) => {
		e.preventDefault();
		const text = field.value.trim();
		addLine(`${where(mark?.on)}${markText()}: ${text}`, !text);
		if (!text) release = () => {};
		close();
	});
	form.append(field);
	const add = addButton(form, "Add", "Add it to your message (Enter). Without text, you write the rest in the message.", () => {});
	add.type = "submit";
	addButton(form, "Cancel", "Cancel (Esc)", close);
	form.addEventListener("keydown", (e) => {
		if (e.key !== "Escape") return;
		e.preventDefault();
		e.stopPropagation();
		close();
	});

	addButton(bar, "Note", "Write a note on this into your message (N)", open);
	// There is nothing to see of a sound.
	if (at) addButton(bar, "⤢", "Fill the tab (F), Esc to go back", enlarge).ariaLabel = "Fill the tab";
	window.addEventListener("keydown", (e) => {
		if (e.ctrlKey || e.altKey || e.metaKey || e.target === field) return;
		if (e.key === "n" || e.key === "N") {
			// Not into the field it opens.
			e.preventDefault();
			open();
		} else if (at && (e.key === "f" || e.key === "F")) enlarge();
	});
}
