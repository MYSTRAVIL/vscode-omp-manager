// @ts-check
// One picture or a set of them, one at a time, with a button to pick one. In a frame of the Tern page (media/tern.js),
// served by src/embeds.ts.

const stage = /** @type {HTMLElement} */ (document.querySelector("main"));
const picture = /** @type {HTMLImageElement} */ (stage.querySelector("img"));
const bar = /** @type {HTMLElement} */ (document.querySelector("nav"));
const thumbs = [...document.querySelectorAll(".strip button")];
const strip = document.querySelector(".strip");

let at = 0;
const caption = document.createElement("output");
/** @param {number} n */
function show(n) {
	at = (n + names.length) % names.length;
	picture.src = `m/${at}`;
	picture.alt = names[at];
	const name = names[at].split("/").at(-1);
	caption.textContent = names.length > 1 ? `${at + 1} / ${names.length}  ${name}` : (name ?? "");
	caption.title = names[at];
	for (const [k, thumb] of thumbs.entries()) thumb.ariaCurrent = String(k === at);
	const thumb = /** @type {HTMLElement | undefined} */ (thumbs[at]);
	if (thumb && strip) strip.scrollLeft = thumb.offsetLeft - (strip.clientWidth - thumb.offsetWidth) / 2;
}

if (names.length > 1) {
	addButton(bar, "‹", "Previous (←)", () => show(at - 1)).ariaLabel = "Previous";
	addButton(bar, "›", "Next (→)", () => show(at + 1)).ariaLabel = "Next";
	for (const [k, thumb] of thumbs.entries()) thumb.addEventListener("click", () => show(k));
}
bar.append(caption);
if (names.length > 1) {
	const pick = () => {
		thumbs[at].classList.add("picked");
		addLine(`Pick: ${quoted(names[at])}`);
	};
	addButton(bar, "Pick", "Write this choice into your message (P)", pick);
	window.addEventListener("keydown", (e) => {
		if (e.ctrlKey || e.altKey || e.metaKey || e.target instanceof HTMLInputElement) return;
		const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
		if (step) show(at + step);
		else if (e.key === "p" || e.key === "P") pick();
	});
}
takeNotes({ bar, where: () => quoted(names[at]), at: () => picture });
stage.addEventListener("click", enlarge);
window.addEventListener("focus", () => {
	if (document.activeElement === document.body) stage.focus();
});
show(0);
