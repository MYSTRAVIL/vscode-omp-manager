import assert = require("node:assert/strict");
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { conversion, EmbedNames, EmbedServer, parseEmbedUrl, trimCache } from "../src/embeds";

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
	const { src } = await server.open(url("work/a.png"), cwd);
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

test("a path the agent wrote as an address is found, and a name that has a percent sign stays itself", async (t) => {
	const { server, url, cwd } = setup(t, { "work/my clip.png": "space", "work/50%20.png": "percent", "work/50 .png": "decoded" });
	const text = async (name: string) => (await fetch((await server.open(url(name), cwd)).src)).text();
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
		const one = names.read(data.slice(0, at));
		const two = names.read(one.rest + data.slice(at));
		assert.equal(one.text + two.text + two.rest, data, `cut at ${at}`);
		assert.equal(names.all().length, 1, `cut at ${at}`);
	}
	assert.equal(new EmbedNames().read("\x1b_tsp;f;{", true).text, "\x1b_tsp;f;{", "omp ended");
});

test("embeds of sound get a low box, and nothing but embeds changes", () => {
	const height = (url: string) => nodes(new EmbedNames().read(message({ url, title: "x" })).text)[0].h;
	assert.equal(height("file:///C:/a%20b/voice.mp3"), "72px");
	assert.equal(height("file:///voice.WAV#t=3"), "72px");
	for (const url of ["file:///a.mp4", "file:///a.mp3.html", "https://x.example/a.mp3"]) assert.equal(height(url), undefined);
	const quoted = JSON.stringify({ text: message({ url: "file:///voice.mp3" }) });
	assert.equal(new EmbedNames().read(quoted).text, quoted, "the same words inside a text");
});
