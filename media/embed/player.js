// @ts-check
// The player for one video or audio file, in a frame of the Tern page (media/tern.js), served by src/embeds.ts.
// The frame is sandboxed, so it reaches the page only through messages.

const media = /** @type {HTMLMediaElement} */ (document.querySelector("video, audio"));
const note = /** @type {HTMLElement} */ (document.querySelector(".note"));
const say = (/** @type {string} */ text = "") => {
	note.textContent = text;
	note.hidden = !text;
};
const tell = (/** @type {string} */ state) => parent.postMessage({ omp: "media", state, t: media.currentTime }, "*");

/** `83`, `1:23` or `1:02:03` in seconds. @param {string} [text] */
const seconds = (text = "") => (/^\d+(:\d+)*(\.\d+)?$/.test(text) ? text.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) : undefined);
const hash = new URLSearchParams(location.hash.slice(1));
const [from, to] = (hash.get("t") ?? "").split(",").map(seconds);
/** Where to stop once, for a part such as `#t=83,95`. */
let end = to;

media.addEventListener("loadedmetadata", () => {
	if (from) media.currentTime = from;
});
media.addEventListener("timeupdate", () => {
	if (end !== undefined && media.currentTime >= end) {
		end = undefined;
		media.pause();
	}
	tell(media.paused ? "paused" : "playing");
});
for (const [event, state] of [["playing", "playing"], ["pause", "paused"], ["ended", "ended"]]) media.addEventListener(event, () => tell(state));

/** Height of Chromium's own controls at the bottom of a video. */
const CONTROLS = 80;
media.addEventListener("click", (e) => {
	if (media instanceof HTMLAudioElement || e.offsetY > media.clientHeight - CONTROLS) return;
	const was = media.paused;
	// After Chromium's own reaction, which is none in VS Code 1.151 but plays or pauses in other versions.
	setTimeout(() => {
		if (media.paused !== was) return;
		if (was) void media.play().catch(() => {});
		else media.pause();
	});
});

let failed = false;
media.addEventListener("error", () => {
	failed = true;
	void info.then((i) => say(`VS Code cannot play this file${i.codecs ? ` (${i.codecs})` : ""}.`));
});
// A sound VS Code cannot play is converted before the file arrives.
const waiting = setTimeout(() => say("Preparing the sound…"), 400);
const info = fetch("info")
	.then((r) => r.json())
	.catch(() => ({}))
	.then((i) => {
		clearTimeout(waiting);
		if (!failed) say(i.note);
		return i;
	});

/** @type {number | null | undefined} */
let fps;
void info.then((i) => (fps = i.fps?.[0]));
const shownTime = frameTime(media);
takeNotes({
	bar: /** @type {HTMLElement} */ (document.querySelector(".tools")),
	where: () => `${quoted(names[0])} ${moment(shownTime(), fps)}`,
	at: media instanceof HTMLVideoElement ? () => media : undefined,
	hold: () => {
		const played = !media.paused;
		media.pause();
		// They would cover what is at the bottom of the picture.
		media.controls = media instanceof HTMLAudioElement;
		return () => {
			media.controls = true;
			if (played) void media.play().catch(() => {});
		};
	},
});
document.body.classList.add("paused");
media.addEventListener("playing", () => document.body.classList.remove("paused"));
media.addEventListener("pause", () => document.body.classList.add("paused"));

window.addEventListener("focus", () => {
	if (document.activeElement === document.body) media.focus();
});
window.addEventListener("message", (e) => {
	if (e.source === parent && e.data?.omp === "pause") media.pause();
});
