import assert = require("node:assert/strict");
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { boxOf, conversion, Draft, EmbedNames, EmbedServer, inPieces, MarkdownPictures, noteLine, parseEmbedUrl, trimCache, WholeMessages } from "../src/embeds";

const PARTS = path.join(__dirname, "..", "..", "media", "embed");

/** A folder with files, and a server for embeds in it. */
function setup(t: TestContext, files: Record<string, string | Buffer> = {}) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-embeds-")));
	const write = (name: string, data: string | Buffer) => {
		const file = path.join(dir, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, data);
		return file;
	};
	for (const [name, data] of Object.entries(files)) write(name, data);
	const log: string[] = [];
	const server = new EmbedServer(PARTS, path.join(dir, "cache"), (text) => log.push(text));
	t.after(() => {
		server.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const url = (name: string) => pathToFileURL(path.join(dir, name)).href;
	return { dir, server, url, log, cwd: path.join(dir, "work") };
}

/** GET with a path sent as written: `fetch` would resolve `..` itself. */
function raw(base: string, at: string, headers: Record<string, string> = {}): Promise<number | undefined> {
	const { hostname, port } = new URL(base);
	return new Promise((resolve, reject) => {
		http.get({ hostname, port, path: at, headers, agent: false }, (res) => (res.resume(), resolve(res.statusCode))).on("error", reject);
	});
}

function hasFfmpeg(): boolean {
	try {
		execFileSync("ffmpeg", ["-version"], { windowsHide: true, stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

test("a player can seek: the server sends just the bytes asked for", async (t) => {
	const { server, url, cwd } = setup(t, { "work/a.png": "0123456789" });
	const src = new URL("m/0", (await server.open(url("work/a.png"), cwd)).src);
	const get = async (range?: string) => {
		const r = await fetch(src, range ? { headers: { range } } : {});
		return [r.status, r.headers.get("content-range"), await r.text()];
	};
	assert.deepEqual(await get(), [200, null, "0123456789"]);
	assert.deepEqual(await get("bytes=2-4"), [206, "bytes 2-4/10", "234"]);
	assert.deepEqual(await get("bytes=7-"), [206, "bytes 7-9/10", "789"]);
	assert.deepEqual(await get("bytes=-3"), [206, "bytes 7-9/10", "789"]);
	assert.deepEqual(await get("bytes=8-99"), [206, "bytes 8-9/10", "89"]);
	assert.deepEqual(await get("bytes=10-"), [416, "bytes */10", ""]);
});

test("an HTML file loads what lies in the session's folder and nothing outside it, by any spelling", async (t) => {
	const { dir, server, url, cwd } = setup(t, {
		"work/out/report.html": "<h1>Report</h1>",
		"work/style.css": "h1{}",
		"work/data.json": "{}",
		"secret.txt": "secret",
	});
	fs.symlinkSync(dir, path.join(cwd, "link"), "junction");
	const { src } = await server.open(url("work/out/report.html"), cwd);
	const page = await fetch(src);
	assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
	const html = await page.text();
	assert.match(html, /^<h1>Report<\/h1><script src="[^"]+"><\/script>$/);
	assert.equal((await fetch(new URL(/src="([^"]+)"/.exec(html)![1], src))).status, 200);
	const style = await fetch(new URL("../style.css", src));
	assert.equal(style.status, 200);
	assert.equal(style.headers.get("access-control-allow-origin"), "*");
	assert.equal((await fetch(new URL("../data.json", src))).headers.get("access-control-allow-origin"), null, "the page cannot read data files");
	const root = new URL("../", src).pathname;
	for (const at of ["../secret.txt", "..%2fsecret.txt", "..%5csecret.txt", "%2e%2e/secret.txt", "link/secret.txt", `${encodeURIComponent(path.join(dir, "secret.txt"))}`]) {
		assert.notEqual(await raw(src, root + at), 200, at);
	}
});

test("an HTML file outside the session's folder gets only its own folder", async (t) => {
	const { server, url, cwd } = setup(t, { "other/deep/page.html": "page", "other/deep/a.js": "1", "other/b.js": "2" });
	const { src } = await server.open(url("other/deep/page.html"), cwd);
	assert.equal((await fetch(new URL("a.js", src))).status, 200);
	assert.notEqual(await raw(src, `${new URL(".", src).pathname}../b.js`), 200);
});

test("only an embed's own address reaches its files, and only under this computer's name", async (t) => {
	const { server, url, cwd } = setup(t, { "work/a.png": "a" });
	const { src } = await server.open(url("work/a.png"), cwd);
	const { pathname } = new URL(src);
	assert.equal(await raw(src, pathname), 200);
	assert.equal(await raw(src, pathname.replace(/^\/\w{4}/, "/0000")), 404);
	assert.equal(await raw(src, pathname, { host: "evil.example:80" }), 403);
});

test("the Tern page can read a shared file, as the type its module needs", async (t) => {
	const { dir, server } = setup(t, { "work/tern.wasm": "module" });
	const answer = await fetch(await server.share(path.join(dir, "work", "tern.wasm")));
	assert.equal(await answer.text(), "module");
	assert.equal(answer.headers.get("content-type"), "application/wasm");
	assert.equal(answer.headers.get("access-control-allow-origin"), "*");
});

test("a comparison takes its second file from the session's folder or beside the first, and names what is missing", async (t) => {
	const { dir, server, url, cwd } = setup(t, { "work/shots/a 1.png": "A", "work/shots/b.png": "beside", "work/shots/c&d.png": "C", "work/top.png": "top", "work/x.mp3": "x" });
	const second = async (versus: string) => {
		const { src } = await server.open(`${url("work/shots/a 1.png")}?vs=${versus}`, cwd);
		const html = await (await fetch(src)).text();
		return html.includes("compare.js") ? (await fetch(new URL("m/1", src))).text() : html.replace(/<[^>]+>/g, "");
	};
	assert.equal(await second("b.png"), "beside");
	assert.equal(await second("top.png"), "top");
	assert.equal(await second("shots/c&d.png"), "C");
	assert.equal(await second(encodeURIComponent(path.join(dir, "work", "top.png"))), "top");
	assert.equal(await second("shots/c%2526d.png"), "C", "encoded twice");
	assert.match(await second("gone.png"), /File not found: .*gone\.png/);
	assert.match(await second("x.mp3"), /Can only compare/);
});

test("a set takes a list and patterns, from the session's folder or beside the first, in the order of their numbers", async (t) => {
	const { server, url, cwd } = setup(t, { "work/looks/a 10.webp": "x", "work/looks/a 2.webp": "x", "work/looks/notes.txt": "x", "work/looks/b.png": "x", "work/top.png": "x", "work/clip.mp4": "x" });
	const page = async (address: string) => (await fetch((await server.open(address, cwd)).src)).text();
	const names = async (address: string) => JSON.parse((/data-names="([^"]*)"/.exec(await page(address))?.[1] ?? "null").replace(/&#(\d+);/g, (_all, code) => String.fromCharCode(Number(code))));
	assert.deepEqual(await names(url("work/looks/a *.webp").replace("%2A", "*")), ["looks/a 2.webp", "looks/a 10.webp"]);
	assert.deepEqual(await names(`${url("work/looks/b.png")}?set=top.png|a 2.webp|looks/*.webp`), ["looks/b.png", "top.png", "looks/a 2.webp", "looks/a 10.webp"]);
	assert.deepEqual(await names(url("work/top.png")), ["top.png"]);
	assert.match(await page(url("work/looks/*.gif")), /No picture matches/);
	assert.match(await page(`${url("work/top.png")}?set=gone.png`), /File not found: .*gone\.png/);
	assert.match(await page(`${url("work/top.png")}?set=clip.mp4`), /only pictures, not clip\.mp4/);
});

test("only pages of ours may write notes", async (t) => {
	const { server, url, cwd } = setup(t, { "work/a.png": "x", "work/page.html": "x" });
	assert.equal((await server.open(url("work/a.png"), cwd)).own, true);
	assert.equal((await server.open(url("work/page.html"), cwd)).own, false);
});

test("a note gets a line of its own at the cursor of the draft, whatever omp did to the draft before", () => {
	const draft = new Draft();
	const input = "dock/composer/composer/line/input";
	const frame = (...ops: unknown[]) => `\x1b_tsp;f;${JSON.stringify({ sf: "s:1", s: 1, ops })}\x1b\\`;
	assert.equal(draft.placed("N"), undefined, "no input box yet");
	draft.read(`\x1b[?25l\x1b_tsp;o;${JSON.stringify({ sf: "s:1", doc: { id: "dock", c: [{ id: input, k: "editor", p: { text: "", cursor: 0 } }] } })}\x1b\\`);
	assert.equal(draft.placed("N"), "N\n");
	draft.read(frame(["text", input, "append", "hello"], ["set", input, { cursor: 5 }]));
	assert.equal(draft.placed("N"), "\nN\n");
	assert.equal(draft.placed("N", true), "\nN", "the user goes on writing");
	draft.read(frame(["splice", input, 5, 0, "\nN\n"], ["set", input, { cursor: 8 }]));
	assert.equal(draft.has("N"), true);
	assert.equal(draft.placed("M"), "M\n");
	draft.read(frame(["set", input, { cursor: 5 }]));
	assert.equal(draft.placed("M"), "\nM");
	draft.read(frame(["focus", "layer/settings/search"]));
	assert.equal(draft.placed("M"), undefined, "another field has the keyboard");
	draft.read(frame(["focus", input]));
	assert.equal(draft.placed("M"), "\nM");
	draft.read(frame(["del", "dock/composer/composer"]));
	assert.equal(draft.placed("M"), undefined, "a question took the place of the box");
	draft.read(frame(["add", "dock/composer/composer", "dock", null, { id: "dock/composer/composer", k: "col", c: [{ id: input, k: "editor", p: { text: "x" } }] }]));
	assert.equal(draft.placed("M"), "\nM\n");
});

test("a note cannot press a key", () => {
	assert.equal(noteLine("a\x1b[201~\rb\nc\u009bd"), "a [201~ b c d");
});

test("a path the agent wrote as an address is found, and a name that has a percent sign stays itself", async (t) => {
	const { server, url, cwd } = setup(t, { "work/my clip.png": "space", "work/50%20.png": "percent", "work/50 .png": "decoded" });
	const text = async (name: string) => (await fetch(new URL("m/0", (await server.open(url(name), cwd)).src))).text();
	assert.equal(await text("work/my%20clip.png"), "space");
	assert.equal(await text("work/50%20.png"), "percent");
});

test("a share on another machine is not opened", () => {
	assert.throws(() => parseEmbedUrl("file://nas/films/a.mp4"));
	assert.throws(() => parseEmbedUrl("https://example.com/a.mp4"));
});

test("a file name cannot put markup or styles into the player", async (t) => {
	const { server, url, cwd } = setup(t, { "work/a'&b.mp3": "x" });
	const { src, sound } = await server.open(url("work/a'&b.mp3"), cwd, { bg: "#111", fg: "red;}</html><script>", "x\"y": "1" });
	const html = await (await fetch(src)).text();
	assert.equal(sound, true);
	assert.match(html, /<title>a&#39;&#38;b\.mp3<\/title>/);
	assert.match(html, /style="--bg:#111"/);
});

test("only what VS Code cannot play is converted, and the picture is never encoded again", () => {
	const mp4 = "mov,mp4,m4a,3gp,3g2,mj2";
	assert.equal(conversion("a.mp4", { format: mp4, video: "h264", audio: "mp3" }), undefined);
	assert.equal(conversion("a.mp4", { format: mp4, video: "h264" }), undefined, "no sound");
	assert.equal(conversion("a.webm", { format: "matroska,webm", video: "vp9", audio: "opus" }), undefined);
	assert.equal(conversion("a.mp3", { format: "mp3", video: "mjpeg", audio: "mp3" }), undefined, "a cover picture");
	assert.equal(conversion("a.wav", { format: "wav", audio: "pcm_s24le" }), undefined);
	assert.equal(conversion("a.m4a", { format: mp4, audio: "aac" })?.ext, "flac");
	for (const [file, probe] of [["a.mp4", { format: mp4, video: "h264", audio: "aac" }], ["a.mkv", { format: "matroska,webm", video: "h264", audio: "opus" }]] as const) {
		const args = conversion(file, probe)?.args ?? [];
		assert.equal(args[args.indexOf("-c:v") + 1], "copy", file);
	}
});

test("a video with AAC sound arrives with sound VS Code plays, converted once", { skip: !hasFfmpeg() }, async (t) => {
	const { dir, server, url, log, cwd } = setup(t);
	fs.mkdirSync(cwd);
	const file = path.join(cwd, "clip.mp4");
	execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=d=1:s=64x64", "-f", "lavfi", "-i", "sine=d=1", "-c:v", "libx264", "-c:a", "aac", file], { windowsHide: true });
	for (let n = 0; n < 2; n++) {
		const { src, media } = await server.open(`${url("work/clip.mp4")}#t=0.5`, cwd);
		assert.equal(media, true);
		const got = path.join(dir, "got.mp4");
		fs.writeFileSync(got, Buffer.from(await (await fetch(new URL("m/0", src))).arrayBuffer()));
		const codecs = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", got], { windowsHide: true, encoding: "utf8" });
		assert.deepEqual(codecs.trim().split(/\s+/), ["h264", "flac"]);
	}
	assert.equal(log.filter((l) => l.startsWith("converted")).length, 1);
	assert.equal(fs.readdirSync(path.join(dir, "cache")).length, 1, "no partial file stays");
});

test("a broken video still opens, and says that its sound may be missing", { skip: !hasFfmpeg() }, async (t) => {
	const { server, url, cwd } = setup(t, { "work/broken.mp4": "not a video" });
	const { src } = await server.open(url("work/broken.mp4"), cwd);
	assert.match(await (await fetch(new URL("info", src))).text(), /could not be converted/);
	assert.equal(await (await fetch(new URL("m/0", src))).text(), "not a video");
});

test("the cache keeps recent files up to its limit, the newest first", (t) => {
	const { dir } = setup(t, { "c/old": "1234", "c/mid": "1234", "c/new": "1234" });
	const cache = path.join(dir, "c");
	const now = Date.now();
	const hour = 60 * 60 * 1000;
	for (const [name, hours] of [["old", 25], ["mid", 2], ["new", 1]] as const) fs.utimesSync(path.join(cache, name), new Date(now - hours * hour), new Date(now - hours * hour));
	trimCache(cache, now);
	assert.deepEqual(fs.readdirSync(cache), ["mid", "new"]);
	trimCache(cache, now, 7);
	assert.deepEqual(fs.readdirSync(cache), ["new"]);
});

const message = (...nodes: { url: string; title?: string }[]) => `\x1b_tsp;f;${JSON.stringify({ ops: nodes.map((p) => ({ id: "a", k: "web", p: { role: "omp.embed", ...p } })) })}\x1b\\`;
const nodes = (text: string) => (JSON.parse(/\{.*\}/s.exec(text)![0]).ops as { p: { url: string; title: string; h?: string } }[]).map((o) => o.p);

test("every embed gets a caption of its own, also when a reply uses a title twice or none", () => {
	const names = new EmbedNames();
	const clip = "file:///C:/a/my%20clip.mp4";
	const first = names.read(message({ url: `${clip}#t=3`, title: "Clip" }, { url: `${clip}#t=9`, title: "Clip" }, { url: clip }, { url: "https://example.com/", title: 'The "best"\n site' }));
	assert.deepEqual(nodes(first.text).map((p) => p.title), ["Clip", "Clip (2)", "my clip.mp4", 'The "best" site']);
	assert.deepEqual(first.added[1], ["Clip (2)", `${clip}#t=9`]);
	const again = names.read(message({ url: `${clip}#t=9`, title: "Clip" }));
	assert.equal(nodes(again.text)[0].title, "Clip (2)", "omp sends its interface again after a reload");
	assert.deepEqual(again.added, []);
	assert.equal(names.all().length, 4);
});

test("an embed in a message that arrives in pieces is found once it is whole, and no output is lost", () => {
	const data = `before${message({ url: "file:///a.mp4", title: "A" })}after`;
	for (let at = 1; at < data.length; at++) {
		const names = new EmbedNames();
		const messages = new WholeMessages();
		const one = names.read(messages.read(data.slice(0, at)));
		const two = names.read(messages.read(data.slice(at)));
		assert.equal(one.text + two.text, data, `cut at ${at}`);
		assert.equal(names.all().length, 1, `cut at ${at}`);
	}
	assert.equal(new WholeMessages().read("\x1b_tsp;f;{", true), "\x1b_tsp;f;{", "omp ended");
});

test("a long chat that omp sends in pieces keeps its text, embeds and pictures, and goes on in pieces Tern takes", () => {
	const words = 'a😀 picture ![x](a.png) and "quotes" '.repeat(1500);
	const body = JSON.stringify({ sf: "s:1", ops: [["add", "main", "s:1", null, { id: "t", k: "md", p: { text: words } }], ["add", "e", "main", null, { id: "e", k: "web", p: { role: "omp.embed", url: "file:///a.html", title: "Page" } }]] });
	for (const size of [997, 15_000]) {
		const cuts = Array.from({ length: Math.ceil(body.length / size) }, (_, n) => body.slice(n * size, (n + 1) * size));
		const sent = `before${cuts.map((cut, n) => `\x1b_tsp;f;c=7;${n < cuts.length - 1 ? "m=1;" : ""}${cut}\x1b\\`).join("")}after`;
		const messages = new WholeMessages();
		const names = new EmbedNames();
		const pictures = new MarkdownPictures(() => "http://x/a");
		let out = "";
		for (let at = 0; at < sent.length; at += 4001) out += inPieces(pictures.read(names.read(messages.read(sent.slice(at, at + 4001))).text));
		const pieces = [...out.matchAll(/\x1b_tsp;f;c=e;(m=1;)?([^\x1b]*)\x1b\\/g)];
		assert.ok(pieces.length > 1 && pieces.every((p) => Buffer.byteLength(p[0]) < 65_536 && !/^[\w-]+=/.test(p[2])));
		assert.deepEqual(pieces.map((p) => p[1]), [...pieces.slice(1).map(() => "m=1;"), undefined]);
		assert.equal(Buffer.from(out).toString(), out, "no character is cut in two");
		const { ops } = JSON.parse(pieces.map((p) => p[2]).join(""));
		assert.equal(ops[0][4].p.text, words.replaceAll("(a.png)", "(http://x/a)"));
		assert.equal(names.all().length, 1);
		assert.ok(out.startsWith("before") && out.endsWith("after"));
	}
});

test("a video's box has the video's shape, is never wider than a reading column, and leaves room for the buttons", () => {
	assert.deepEqual(boxOf({ width: 1920, height: 1080 }), { width: 720, height: 405 });
	assert.deepEqual(boxOf({ width: 1080, height: 1920 }), { width: 304, height: 540 });
	assert.deepEqual(boxOf({ width: 480, height: 270 }), { width: 480, height: 270 }, "not blown up");
	assert.deepEqual(boxOf({ width: 160, height: 120 }), { width: 320, height: 240 });
	assert.deepEqual(boxOf({ width: 1080, height: 1920 }, 39, 400), { width: 400, height: 579 }, "with the bar of a comparison");
});

test("a video is measured as it shows, and one that cannot be measured gets the usual shape", { skip: !hasFfmpeg() }, async (t) => {
	const { server, url, cwd } = setup(t, { "work/broken.mp4": "not a video", "work/page.html": "x" });
	const ff = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", ...args], { windowsHide: true, cwd });
	ff("-f", "lavfi", "-i", "testsrc=d=1:s=640x360", "-c:v", "libx264", "wide clip.mp4");
	ff("-display_rotation", "90", "-i", "wide clip.mp4", "-c", "copy", "turned.mp4");
	ff("-i", "wide clip.mp4", "-frames:v", "1", "a.png");
	assert.deepEqual(await server.box(`${url("work/wide clip.mp4")}#t=3`, cwd), { width: 640, height: 360 });
	assert.deepEqual(await server.box(url("work/turned.mp4"), cwd), { width: 304, height: 540 });
	assert.deepEqual(await server.box(`${url("work/a.png")}?vs=b.png`, cwd), { width: 640, height: 399 });
	assert.deepEqual(await server.box(url("work/a.png"), cwd), { width: 640, height: 399 }, "a picture, with its buttons");
	assert.deepEqual(await server.box(`${url("work/a.png")}?set=a.png`, cwd), { width: 640, height: 399 }, "the same picture twice is one");
	fs.copyFileSync(path.join(cwd, "a.png"), path.join(cwd, "b.png"));
	for (const set of ["work/*.png", "work/*"]) assert.deepEqual(await server.box(url(set), cwd), { width: 640, height: 463 }, "and a row of small ones");
	const info = async (name: string) => (await fetch(new URL("info", (await server.open(url(name), cwd)).src))).json() as Promise<{ fps: unknown }>;
	assert.deepEqual((await info("work/wide clip.mp4")).fps, [25]);
	assert.deepEqual(await server.box(url("work/broken.mp4"), cwd), { width: 720, height: 405 });
	assert.equal(await server.box(url("work/gone.mp4"), cwd), undefined);
});

test("only videos and comparisons are measured, each once, and their box goes to Tern", () => {
	const names = new EmbedNames();
	const clip = "file:///C:/a/clip.mp4#t=3";
	const data = message({ url: clip }, { url: clip }, { url: "file:///a.png?vs=b.png" }, { url: "file:///page.html" }, { url: "file:///v.mp3" }, { url: "https://x.example/a.mp4" });
	assert.deepEqual(names.unmeasured(data), [clip, "file:///a.png?vs=b.png"]);
	assert.deepEqual(names.unmeasured(message({ url: "file:///looks/*" })), ["file:///looks/*"]);
	names.measured(clip, { width: 304, height: 540 });
	names.measured("file:///a.png?vs=b.png", undefined);
	assert.deepEqual(names.unmeasured(data), []);
	const boxes = nodes(names.read(data).text) as { w?: string; h?: string }[];
	assert.deepEqual(boxes.slice(0, 4).map((b) => [b.w, b.h]), [["304px", "540px"], ["304px", "540px"], [undefined, undefined], [undefined, undefined]]);
});

/** What Tern has as the text of a Markdown node after these pieces of a reply. */
function markdown(...pieces: string[]): string {
	const pictures = new MarkdownPictures((src) => (/^(a|b c)\.png$/.test(src) ? `http://x/${src[0]}` : undefined));
	const frame = (op: unknown) => pictures.read(`\x1b_tsp;f;${JSON.stringify({ ops: [op] })}\x1b\\`);
	const first = frame(["add", "main", { id: "t0", k: "md", p: { stream: true, text: pieces[0] } }]);
	const rest = pieces.slice(1).map((p) => JSON.parse(/\{.*\}/s.exec(frame(["text", "t0", "append", p]))![0]).ops[0][3]);
	return JSON.parse(/\{.*\}/s.exec(first)![0]).ops[0][2].p.text + rest.join("");
}

test("a local picture in the Markdown of a reply gets an address Tern can fetch, and code stays as written", () => {
	const reply = [
		":::column One", '<img src="a.png" alt="A" width="330px">', ":::", "", "| ![A](a.png) | <img width=80 src='b c.png'> |", "", "![B](<b c.png>) and ![gone](gone.png)",
		"", "```html", '<img src="a.png">', "```", "", 'Inline `<img src="a.png">` and ``![x](a.png) ` `` then ![A](a.png)', "", "~~~", "```", "![A](a.png)", "~~~", '<img src="a.png">',
	].join("\n");
	const shown = [
		":::column One", '<img src="http://x/a" alt="A" width="330px">', ":::", "", '| ![A](http://x/a) | <img width=80 src="http://x/b"> |', "", "![B](http://x/b) and ![gone](gone.png)",
		"", "```html", '<img src="a.png">', "```", "", 'Inline `<img src="a.png">` and ``![x](a.png) ` `` then ![A](http://x/a)', "", "~~~", "```", "![A](a.png)", "~~~", '<img src="http://x/a">',
	].join("\n");
	assert.equal(markdown(reply), shown);
	// omp sends a tag whole, but code marks can come in pieces.
	for (const cut of [/(?<=``)(?=`html)/, /(?<=html)/, /(?<=Inline `)/, /(?<=\n)/]) assert.equal(markdown(...reply.split(cut)), shown, String(cut));
});

test("only Markdown changes: the same words in a code view stay", () => {
	const pictures = new MarkdownPictures(() => "http://x/a");
	const code = `\x1b_tsp;f;${JSON.stringify({ ops: [["add", "main", { id: "c", k: "code", p: { text: '<img src="a.png">' } }], ["text", "c", "append", '<img src="a.png">'], ["set", "c", { text: '<img src="a.png">' }]] })}\x1b\\`;
	assert.equal(pictures.read(code), code);
});

test("a picture keeps its address until its file changes, and only pictures on this computer get one", async (t) => {
	const { dir, server, url, cwd } = setup(t, { "other/a 1.png": "one", "work/notes.txt": "x" });
	assert.equal(server.picture("../other/a 1.png", cwd), undefined, "no server yet");
	await server.ready();
	const first = server.picture("../other/a 1.png", cwd)!;
	assert.equal(await (await fetch(first)).text(), "one");
	for (const same of ["../other/a%201.png", path.join(dir, "other", "a 1.png"), url("other/a 1.png")]) assert.equal(server.picture(same, cwd), first, same);
	fs.writeFileSync(path.join(dir, "other", "a 1.png"), "second");
	const second = server.picture("../other/a 1.png", cwd)!;
	assert.notEqual(second, first);
	assert.equal(await (await fetch(second)).text(), "second");
	for (const none of ["notes.txt", "gone.png", "https://x.example/a.png", "data:image/png;base64,AA", "//nas/films/a.png", "\\\\nas\\films\\a.png", "file://nas/a.png"]) assert.equal(server.picture(none, cwd), undefined, none);
});

test("embeds of sound get a low box, and nothing but embeds changes", () => {
	const height = (url: string) => nodes(new EmbedNames().read(message({ url, title: "x" })).text)[0].h;
	assert.equal(height("file:///C:/a%20b/voice.mp3"), "72px");
	assert.equal(height("file:///voice.WAV#t=3"), "72px");
	for (const url of ["file:///a.mp4", "file:///a.mp3.html", "https://x.example/a.mp3"]) assert.equal(height(url), undefined);
	const quoted = JSON.stringify({ text: message({ url: "file:///voice.mp3" }) });
	assert.equal(new EmbedNames().read(quoted).text, quoted, "the same words inside a text");
});
