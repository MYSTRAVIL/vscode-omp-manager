// @ts-check
// In every local page an embed shows: the wheel scrolls the chat below the frame, and Escape gives the keyboard back
// to it. An HTML file scrolls itself once it has the keyboard.
{
	const chatOnly = document.documentElement.dataset.wheel === "chat";
	window.addEventListener(
		"wheel",
		(e) => {
			if (e.ctrlKey || (!chatOnly && document.hasFocus())) return;
			e.preventDefault();
			parent.postMessage({ omp: "wheel", dx: e.deltaX, dy: e.deltaY, mode: e.deltaMode, shift: e.shiftKey, x: e.clientX, y: e.clientY }, "*");
		},
		{ capture: true, passive: false },
	);
	window.addEventListener("keydown", (e) => {
		if (e.key === "Escape" && !e.defaultPrevented) parent.postMessage({ omp: "leave" }, "*");
	});
}
