// @ts-check
// Two pictures or two videos over each other with a slider, or side by side. In a frame of the Tern page
// (media/tern.js), served by src/embeds.ts.

const stage = /** @type {HTMLElement} */ (document.querySelector("main"));
const bar = /** @type {HTMLElement} */ (document.querySelector("nav"));
const note = /** @type {HTMLElement} */ (document.querySelector(".note"));

// ---- Slider ----

let at = 50;
/** @param {number} percent */
function slide(percent) {
	at = Math.min(100, Math.max(0, percent));
	stage.style.setProperty("--at", `${at}%`);
}
const toPointer = (/** @type {PointerEvent} */ e) => {
	const box = stage.getBoundingClientRect();
	slide(((e.clientX - box.left) / box.width) * 100);
};
const sliding = () => stage.classList.contains("slider");
stage.addEventListener("pointerdown", (e) => {
	if (!sliding()) return;
	stage.setPointerCapture(e.pointerId);
	toPointer(e);
});
stage.addEventListener("pointermove", (e) => {
	if (sliding() && stage.hasPointerCapture(e.pointerId)) toPointer(e);
});
stage.addEventListener("keydown", (e) => {
	const step = { ArrowLeft: -2, ArrowRight: 2 }[e.key];
	if (step && sliding()) slide(at + step);
});

// ---- Videos ----

const videos = [...document.querySelectorAll("video")];
let toggle = () => {};
/** The moment both videos show, for a note. */
let when = (/** @type {HTMLElement | undefined} */ _marked) => "";
/** @type {() => () => void} */
let hold = () => () => {};
if (videos.length === 2) {
	const [a, b] = videos;
	/** The longer one leads. */
	let lead = a;
	let follow = b;
	const tell = (/** @type {string} */ state) => parent.postMessage({ omp: "media", state, t: lead.currentTime }, "*");
	const clock = (/** @type {number} */ s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

	const play = addButton(bar, "Play", "Play or pause (Space)", () => toggle());
	const seek = document.createElement("input");
	seek.type = "range";
	seek.min = "0";
	seek.step = "0.01";
	seek.value = "0";
	seek.ariaLabel = "Position";
	const time = document.createElement("output");
	bar.append(seek, time);
	b.muted = true;
	const sound = addButton(bar, "Sound: left", "Hear the other video", () => {
		a.muted = !a.muted;
		b.muted = !a.muted;
		sound.textContent = `Sound: ${a.muted ? "right" : "left"}`;
	});

	const show = () => {
		seek.value = String(lead.currentTime);
		time.value = `${clock(lead.currentTime)} / ${clock(lead.duration || 0)}`;
	};
	/** @param {number} t */
	const go = (t) => {
		for (const v of videos) v.currentTime = Math.min(t, v.duration || t);
		show();
	};
	// Keeps the second video on the first: by its speed for a few frames, by a jump for more.
	const sync = () => {
		if (lead.paused) return;
		requestAnimationFrame(sync);
		if (follow.ended || lead.currentTime >= follow.duration) return;
		if (follow.paused) void follow.play().catch(() => {});
		const drift = follow.currentTime - lead.currentTime;
		if (Math.abs(drift) > 0.3 && !follow.seeking) follow.currentTime = lead.currentTime;
		follow.playbackRate = Math.abs(drift) < 0.01 ? 1 : 1 - Math.min(0.1, Math.max(-0.1, drift));
	};
	const start = async () => {
		if (lead.ended) go(0);
		await lead.play().catch(() => {});
		sync();
	};
	toggle = () => {
		if (lead.paused) void start();
		else lead.pause();
	};
	const lengths = videos.map((v) => new Promise((resolve) => v.addEventListener("loadedmetadata", resolve, { once: true })));
	void Promise.all(lengths).then(() => {
		if (b.duration > a.duration) [lead, follow] = [b, a];
		seek.max = String(lead.duration);
		lead.addEventListener("timeupdate", () => {
			show();
			tell(lead.paused ? "paused" : "playing");
		});
		lead.addEventListener("playing", () => {
			play.textContent = "Pause";
			tell("playing");
		});
		lead.addEventListener("pause", () => {
			play.textContent = "Play";
			follow.pause();
			// The same moment in both, to compare the stopped picture.
			if (lead.currentTime < follow.duration) follow.currentTime = lead.currentTime;
			tell("paused");
		});
		lead.addEventListener("ended", () => tell("ended"));
		const hash = new URLSearchParams(location.hash.slice(1));
		const t = (hash.get("t") ?? "").split(",")[0].split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
		go(t || 0);
	});
	seek.addEventListener("input", () => go(Number(seek.value)));
	window.addEventListener("message", (e) => {
		if (e.source === parent && e.data?.omp === "pause") lead.pause();
	});
	const waiting = setTimeout(() => {
		note.textContent = "Preparing the sound…";
		note.hidden = false;
	}, 400);
	const info = fetch("info").then((r) => r.json()).catch(() => ({}));
	/** @type {(number | null)[]} */
	let rates = [];
	const shownTime = new Map(videos.map((v) => [v, frameTime(v)]));
	when = (/** @type {HTMLElement | undefined} */ marked) => {
		const v = videos.find((x) => x === marked) ?? a;
		return ` ${moment(/** @type {() => number} */ (shownTime.get(v))(), rates[videos.indexOf(v)])}`;
	};
	hold = () => {
		const played = !lead.paused;
		lead.pause();
		return () => void (played && start());
	};
	void info.then((i) => {
		rates = i.fps ?? [];
		clearTimeout(waiting);
		note.textContent = i.note ?? "";
		note.hidden = !i.note;
	});
	for (const v of videos)
		v.addEventListener("error", () =>
			void info.then((i) => {
				note.textContent = `VS Code cannot play one of these files${i.codecs ? ` (${i.codecs})` : ""}.`;
				note.hidden = false;
			}),
		);
}

const view = addButton(bar, "Side by side", "Side by side or under a slider", () => {
	stage.classList.toggle("slider");
	view.textContent = sliding() ? "Side by side" : "Slider";
});
view.className = "end";

const sides = /** @type {(HTMLImageElement | HTMLVideoElement)[]} */ ([...document.querySelectorAll("figure > img, figure > video")]);
takeNotes({
	bar,
	where: (marked) => `${marked ? quoted(names[sides.indexOf(marked)]) : names.map(quoted).join(" and ")}${when(marked)}`,
	at: (x) => {
		const box = stage.getBoundingClientRect();
		return sides[x - box.left < (box.width * (sliding() ? at : 50)) / 100 ? 0 : 1];
	},
	hold: () => hold(),
});

window.addEventListener("focus", () => {
	if (document.activeElement === document.body) stage.focus();
});
window.addEventListener("keydown", (e) => {
	if (e.key === " " && e.target === stage) {
		e.preventDefault();
		toggle();
	}
});
