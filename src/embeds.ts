import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// Local files that a reply embeds with `<iframe>` in a Tern session. Tern gives them to the page as `file:`
// addresses, which a webview cannot load, so this serves them on the loopback interface: a player for video
// and audio, a slider for `a.png?vs=b.png`, and HTML files as they are.
//
// Every embed gets an address with a random id of its own. It reaches only the files that embed names and,
// for an HTML file, the folder it may load its scripts, styles and pictures from.

const VIDEO: Readonly<Record<string, string>> = {
	mp4: "video/mp4",
	m4v: "video/mp4",
	mov: "video/mp4",
	webm: "video/webm",
	ogv: "video/ogg",
	mkv: "video/x-matroska",
	avi: "video/x-msvideo",
	m2ts: "video/mp2t",
};
const AUDIO: Readonly<Record<string, string>> = {
	mp3: "audio/mpeg",
	wav: "audio/wav",
	flac: "audio/flac",
	ogg: "audio/ogg",
	oga: "audio/ogg",
	opus: "audio/ogg",
	m4a: "audio/mp4",
	aac: "audio/aac",
	aif: "audio/aiff",
	aiff: "audio/aiff",
	wma: "audio/x-ms-wma",
};
const IMAGE: Readonly<Record<string, string>> = {
	png: "image/png",
	apng: "image/apng",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	jfif: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	bmp: "image/bmp",
	ico: "image/x-icon",
	svg: "image/svg+xml",
};
const PAGE: Readonly<Record<string, string>> = { html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8" };
/** What a page's scripts, styles and fonts need CORS for, since its frame has an origin of its own. Never data: a page must not read other files. */
const CODE: Readonly<Record<string, string>> = {
	js: "text/javascript; charset=utf-8",
	mjs: "text/javascript; charset=utf-8",
	css: "text/css; charset=utf-8",
	woff: "font/woff",
	woff2: "font/woff2",
	ttf: "font/ttf",
	otf: "font/otf",
	wasm: "application/wasm",
};
const TEXT = new Set(["txt", "md", "json", "jsonl", "csv", "tsv", "log", "xml", "yml", "yaml", "toml", "srt", "vtt"]);

/** The files in media/embed. */
const PARTS = new Set(["embed.css", "frame.js", "player.js", "compare.js"]);

const extension = (file: string) => path.extname(file).slice(1).toLowerCase();
type MediaKind = "video" | "audio" | "image";
function mediaKind(file: string): MediaKind | undefined {
	const ext = extension(file);
	return Object.hasOwn(VIDEO, ext) ? "video" : Object.hasOwn(AUDIO, ext) ? "audio" : Object.hasOwn(IMAGE, ext) ? "image" : undefined;
}

function typeOf(file: string): string {
	const ext = extension(file);
	for (const types of [VIDEO, AUDIO, IMAGE, PAGE, CODE]) if (Object.hasOwn(types, ext)) return types[ext];
	return TEXT.has(ext) ? "text/plain; charset=utf-8" : "application/octet-stream";
}

/** The file a `file:` address names, and the second one of a comparison (`?vs=`), as written. */
export function parseEmbedUrl(url: string): { file: string; versus?: string } {
	const parsed = new URL(url);
	// Another machine's share: opening it would send the user's Windows login there.
	if (parsed.protocol !== "file:" || parsed.host) throw new Error("not a file on this computer");
	const versus = /^\?vs=(.+)$/s.exec(parsed.search)?.[1];
	if (versus === undefined) return { file: fileURLToPath(parsed) };
	let name = versus;
	try {
		name = decodeURIComponent(versus);
	} catch {
		// Not encoded: a name with a percent sign.
	}
	return { file: fileURLToPath(parsed), versus: /^file:/i.test(name) ? fileURLToPath(name) : name };
}

/** `file`, or the file its `%20` and such stand for: agents write a path as an address too, and omp encodes it again. */
function existing(file: string): string | undefined {
	if (fs.existsSync(file)) return file;
	try {
		const decoded = decodeURIComponent(file);
		return fs.existsSync(decoded) ? decoded : undefined;
	} catch {
		return undefined;
	}
}

/** The bytes a `Range` header asks for of a file of `size` bytes; null when none of them exist. */
function parseRange(header: string | undefined, size: number): { start: number; end: number } | undefined | null {
	const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
	if (!m || (!m[1] && !m[2])) return undefined;
	const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
	const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
	return start > end || start >= size ? null : { start, end };
}

// ---- What VS Code can play ----

/** What ffprobe says about a file. */
export interface Probe {
	format: string;
	video?: string;
	audio?: string;
	/** The picture as it shows: turned, and with square pixels. */
	size?: Size;
}

export interface Size {
	width: number;
	height: number;
}

// VS Code ships Chromium without AAC, so most .mp4 files would play silent.
const PLAYABLE_AUDIO = new Set(["mp3", "flac", "opus", "vorbis"]);

/**
 * The ffmpeg arguments, between input and output, that make `file` playable, with the new file's extension.
 * Undefined when VS Code plays it as it is. The picture is only copied, never encoded again.
 */
export function conversion(file: string, probe: Probe): { args: string[]; ext: string } | undefined {
	const sound = !probe.audio || PLAYABLE_AUDIO.has(probe.audio);
	if (mediaKind(file) === "audio") {
		if (sound || (probe.format === "wav" && /^pcm_/.test(probe.audio ?? ""))) return undefined;
		return { args: ["-map", "0:a:0", "-c:a", "flac"], ext: "flac" };
	}
	if (sound && (/\bmp4\b/.test(probe.format) || probe.format === "ogg" || extension(file) === "webm")) return undefined;
	return { args: ["-map", "0:v:0", "-map", "0:a:0?", "-c:v", "copy", "-c:a", sound ? "copy" : "flac", "-strict", "experimental"], ext: "mp4" };
}

/** Runs a program at low priority with a hidden console; rejects with its error text. */
function run(program: string, args: string[], timeout: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = execFile(program, args, { windowsHide: true, timeout, maxBuffer: 1 << 24 }, (err, stdout, stderr) =>
			err ? reject(Object.assign(err, { message: stderr.trim().split("\n").at(-1) || err.message })) : resolve(stdout),
		);
		try {
			if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
		} catch {
			// It ended already.
		}
	});
}

interface Stream {
	codec_type: string;
	codec_name?: string;
	width?: number;
	height?: number;
	sample_aspect_ratio?: string;
	side_data_list?: { rotation?: number }[];
}

async function probeFile(file: string, timeout = 30_000): Promise<Probe> {
	const entries = "format=format_name:stream=codec_type,codec_name,width,height,sample_aspect_ratio:stream_side_data=rotation";
	const out = JSON.parse(await run("ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-show_entries", entries, "-of", "json", file], timeout));
	const stream = (type: string) => (out.streams as Stream[] | undefined)?.find((s) => s.codec_type === type);
	const video = stream("video");
	return { format: out.format?.format_name ?? "", video: video?.codec_name, audio: stream("audio")?.codec_name, size: video && shownSize(video) };
}

function shownSize({ width, height, sample_aspect_ratio, side_data_list }: Stream): Size | undefined {
	if (!width || !height) return undefined;
	const [x, y] = (sample_aspect_ratio ?? "").split(":").map(Number);
	const shown = { width: x > 0 && y > 0 ? (width * x) / y : width, height };
	const turned = side_data_list?.some((d) => Math.abs(d.rotation ?? 0) % 180 === 90);
	return turned ? { width: shown.height, height: shown.width } : shown;
}

// ---- Size of the box ----

/** The box of a video that was not measured has this shape. */
const USUAL: Size = { width: 1920, height: 1080 };
/** The largest box, and the narrowest one the player's buttons fit in. */
const BOX: Size = { width: 720, height: 540 };
const MIN_WIDTH = 320;
/** The bar with buttons under a comparison. */
const COMPARE_BAR = 39;
const COMPARE_MIN_WIDTH = 400;
/** Output waits for this, so it is short. */
const MEASURE_MS = 1500;

/** The box for a picture of `size`: its shape, at most `BOX`, and not larger than the picture itself unless the buttons need it. */
export function boxOf(size: Size, compare = false): Size {
	const scale = Math.min(BOX.width / size.width, BOX.height / size.height, Math.max(1, MIN_WIDTH / size.width));
	const width = Math.round(size.width * scale);
	const height = Math.round(size.height * scale);
	return compare ? { width: Math.max(width, COMPARE_MIN_WIDTH), height: height + COMPARE_BAR } : { width, height };
}

/** Whether the `file:` address of an embed shows a video, or two files compared. */
const hasShape = (url: string) => /^file:/i.test(url) && (mediaKind(url.split(/[?#]/)[0]) === "video" || /^[^#]*\?vs=/.test(url));

/** A media file as VS Code can play it. */
interface Playable {
	file: string;
	/** What the player tells the user. */
	note?: string;
	/** For the message when it does not play after all. */
	codecs?: string;
}

const CACHE_AGE_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX_BYTES = 4 * 1024 ** 3;

/** Deletes converted files older than a day, then the oldest ones over the size limit. */
export function trimCache(dir: string, now = Date.now(), maxBytes = CACHE_MAX_BYTES): void {
	let total = 0;
	const files = fs
		.readdirSync(dir)
		.map((name) => path.join(dir, name))
		.flatMap((file) => {
			const stat = fs.statSync(file, { throwIfNoEntry: false });
			return stat?.isFile() ? [{ file, at: stat.mtimeMs, size: stat.size }] : [];
		})
		.sort((a, b) => b.at - a.at);
	for (const f of files) {
		total += f.size;
		if (now - f.at < CACHE_AGE_MS && total <= maxBytes) continue;
		try {
			fs.rmSync(f.file, { force: true });
		} catch {
			// Windows keeps a file that still plays.
		}
	}
}

// ---- Server ----

/** Colors of the user's VS Code theme for the player, by CSS variable name without the dashes. */
export type EmbedTheme = Readonly<Record<string, string>>;

/** One embed's address. */
interface Grant {
	/** The page the embed opens, as HTML; an HTML file or a picture is served itself. */
	html?: string;
	/** What `m/<n>` serves. */
	media: { file: string; playable: () => Promise<Playable> }[];
	/** The folder `f/` serves. */
	root?: string;
	/** The one file this address serves, for the Tern page to fetch. */
	file?: string;
}

/** An embed's address, and whether its page plays something. */
export interface Embed {
	src: string;
	media: boolean;
	/** Only sound, so a small frame is enough. */
	sound: boolean;
}

const MAX_GRANTS = 500;

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function document(title: string, theme: EmbedTheme, body: string): string {
	const style = Object.entries(theme)
		.filter(([name, value]) => /^[a-z]+$/.test(name) && /^[\w#(),.%\s/-]+$/.test(value))
		.map(([name, value]) => `--${name}:${value}`)
		.join(";");
	return `<!doctype html><html lang="en" data-wheel="chat" style="${escapeHtml(style)}"><meta charset="utf-8"><title>${escapeHtml(title)}</title><link rel="stylesheet" href="embed.css"><script src="frame.js"></script>${body}</html>`;
}

const inside = (root: string, file: string) => {
	const rel = path.relative(root, file);
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

export class EmbedServer {
	private readonly grants = new Map<string, Grant>();
	private readonly prepared = new Map<string, Promise<Playable>>();
	/** The id of each picture's address, by file and version. */
	private readonly pictures = new Map<string, string>();
	/** The server's address once it listens. */
	private address: string | undefined;
	private server: http.Server | undefined;
	private base: Promise<string> | undefined;
	/** One conversion at a time. */
	private queue: Promise<unknown> = Promise.resolve();

	/** `parts`: the folder with the player's script and styles. `cache`: where converted files go. `external`: the address a webview reaches the server at. */
	constructor(
		private readonly parts: string,
		private readonly cache: string,
		private readonly log: (text: string) => void,
		private readonly external: (base: string) => Promise<string> = async (base) => base,
	) {}

	/** An address for the `file:` address of an embed, with relative names in it resolved in `cwd`. */
	async open(url: string, cwd: string, theme: EmbedTheme = {}): Promise<Embed> {
		const { grant, at, media, sound } = this.grant(url, cwd, theme);
		return { src: `${await this.add(grant)}/${at}`, media, sound };
	}

	/** An address the Tern page can fetch `file` from. */
	share(file: string): Promise<string> {
		return this.add({ media: [], file });
	}

	/** Starts the server: `picture` has no addresses before that. */
	async ready(): Promise<void> {
		await this.start();
	}

	/**
	 * An address Tern can fetch the picture from that a reply names with `src`; undefined when it names no picture
	 * on this computer. The same for as long as the file does not change, so the reply does not either.
	 */
	picture(src: string, cwd: string): string | undefined {
		// A share on another machine: opening it would send the user's Windows login there.
		if (this.address === undefined || /^[\\/]{2}/.test(src)) return undefined;
		let named = src;
		if (/^file:/i.test(src)) {
			try {
				named = parseEmbedUrl(src).file;
			} catch {
				return undefined;
			}
		} else if (/^[a-z][\w+.-]+:/i.test(src)) return undefined;
		if (mediaKind(named) !== "image") return undefined;
		const file = existing(path.resolve(cwd, named));
		const stat = file === undefined ? undefined : fs.statSync(file, { throwIfNoEntry: false });
		if (file === undefined || !stat?.isFile()) return undefined;
		const version = `${file}\0${stat.mtimeMs}\0${stat.size}`;
		const known = this.pictures.get(version);
		if (known !== undefined && this.grants.has(known)) return `${this.address}/${known}`;
		const id = this.grantId({ media: [], file });
		this.pictures.set(version, id);
		return `${this.address}/${id}`;
	}

	/** The box an embed should get, or undefined to leave it to Tern. */
	async box(url: string, cwd: string): Promise<Size | undefined> {
		let named: { file: string; versus?: string };
		try {
			named = parseEmbedUrl(url);
		} catch {
			return undefined;
		}
		const file = existing(path.resolve(cwd, named.file));
		if (file === undefined) return undefined;
		const probe = await probeFile(file, MEASURE_MS).catch((err) => {
			this.log(`cannot measure ${file}: ${err}`);
			return undefined;
		});
		return boxOf(probe?.size ?? USUAL, named.versus !== undefined);
	}

	private async add(grant: Grant): Promise<string> {
		return `${await this.start()}/${this.grantId(grant)}`;
	}

	private grantId(grant: Grant): string {
		const id = crypto.randomBytes(16).toString("hex");
		this.grants.set(id, grant);
		for (const old of this.grants.keys()) {
			if (this.grants.size <= MAX_GRANTS) break;
			this.grants.delete(old);
		}
		return id;
	}

	dispose(): void {
		this.server?.close();
		this.server?.closeAllConnections();
	}

	private grant(url: string, cwd: string, theme: EmbedTheme): { grant: Grant; at: string; media: boolean; sound: boolean } {
		const page = (title: string, body: string, files: string[] = [], kinds: MediaKind[] = []) => ({
			grant: { html: document(title, theme, body), media: files.map((file) => ({ file, playable: () => this.prepare(file) })) },
			at: "",
			media: kinds.some((k) => k !== "image"),
			sound: kinds.length > 0 && kinds.every((k) => k === "audio"),
		});
		const say = (text: string) => page("omp", `<body class="message"><p>${escapeHtml(text)}</p>`);

		let named: { file: string; versus?: string };
		try {
			named = parseEmbedUrl(url);
		} catch (err) {
			return say(`Cannot show ${url}: ${err instanceof Error ? err.message : err}.`);
		}
		const file = existing(named.file) ?? named.file;
		const files = [file];
		if (named.versus !== undefined) {
			const fromCwd = path.resolve(cwd, named.versus);
			const besideIt = path.resolve(path.dirname(file), named.versus);
			files.push(existing(fromCwd) ?? existing(besideIt) ?? fromCwd);
		}
		const missing = files.find((f) => !fs.statSync(f, { throwIfNoEntry: false })?.isFile());
		if (missing) return say(`File not found: ${missing}`);
		const names = files.map((f) => path.basename(f));
		const kinds = files.map(mediaKind);

		if (files.length === 2) {
			const [a, b] = kinds;
			if (!a || a !== b || a === "audio") return say(`Can only compare two pictures or two videos, not ${names.join(" and ")}.`);
			const figures = names.map((name, n) => `<figure><${a === "image" ? `img src="m/${n}" alt=""` : `video src="m/${n}" preload="auto" playsinline`}>${a === "image" ? "" : "</video>"}<figcaption>${escapeHtml(name)}</figcaption></figure>`).join("");
			return page(names.join(" and "), `<body class="compare ${a}"><main class="slider" tabindex="0">${figures}<div class="handle"></div></main><p class="note" role="status" hidden></p><nav></nav><script src="compare.js"></script>`, files, [a, a]);
		}
		const [kind] = kinds;
		if (kind === "video" || kind === "audio") {
			return page(names[0], `<body class="${kind}"><${kind} controls playsinline preload="metadata" src="m/0" aria-label="${escapeHtml(names[0])}"></${kind}><p class="note" role="status" hidden></p><script src="player.js"></script>`, files, [kind]);
		}
		const ext = extension(file);
		if (!kind && !Object.hasOwn(PAGE, ext) && !TEXT.has(ext)) return say(`VS Code cannot show ${names[0]} here.`);
		// A page may use files beside and above it (`../style.css`), as far as the session's own folder goes.
		const root = Object.hasOwn(PAGE, ext) && inside(cwd, file) ? path.resolve(cwd) : path.dirname(file);
		const at = path.relative(root, file).split(path.sep).map(encodeURIComponent).join("/");
		return { grant: { media: [], root }, at: `f/${at}`, media: false, sound: false };
	}

	/** `file` as VS Code can play it, converted once per version of the file. */
	private prepare(file: string): Promise<Playable> {
		if (mediaKind(file) === "image") return Promise.resolve({ file });
		const stat = fs.statSync(file);
		const key = crypto.createHash("sha256").update(`${file}\0${stat.mtimeMs}\0${stat.size}`).digest("hex").slice(0, 32);
		let playable = this.prepared.get(key);
		if (!playable) {
			playable = this.convert(file, key);
			this.prepared.set(key, playable);
		}
		return playable.then((p) => {
			if (p.file === file || fs.existsSync(p.file)) return p;
			// The cache let go of it.
			const again = this.convert(file, key);
			this.prepared.set(key, again);
			return again;
		});
	}

	private async convert(file: string, key: string): Promise<Playable> {
		let codecs = "";
		try {
			const probe = await probeFile(file);
			codecs = [probe.video, probe.audio].filter(Boolean).join(", ");
			const how = conversion(file, probe);
			if (!how) return { file, codecs };
			const out = path.join(this.cache, `${key}.${how.ext}`);
			if (fs.existsSync(out)) return { file: out, codecs };
			const job = this.queue.then(async () => {
				const started = Date.now();
				fs.mkdirSync(this.cache, { recursive: true });
				trimCache(this.cache);
				// Another window can convert the same file.
				const part = path.join(this.cache, `${key}.${process.pid}.part.${how.ext}`);
				try {
					await run("ffmpeg", ["-nostdin", "-v", "error", "-y", "-protocol_whitelist", "file", "-i", file, ...how.args, part], 15 * 60_000);
					fs.renameSync(part, out);
				} finally {
					fs.rmSync(part, { force: true });
				}
				this.log(`converted the sound of ${file} in ${Date.now() - started} ms`);
			});
			this.queue = job.catch(() => {});
			await job;
			return { file: out, codecs };
		} catch (err) {
			const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
			this.log(`cannot check or convert ${file}: ${missing ? "ffmpeg is not on the PATH" : err}`);
			if (["mp3", "wav", "flac", "webm"].includes(extension(file))) return { file, codecs };
			return { file, codecs, note: missing ? "VS Code plays no AAC sound. With ffmpeg on the PATH, omp-manager converts it." : "The sound could not be converted, so this may play silent." };
		}
	}

	private start(): Promise<string> {
		this.base ??= new Promise<string>((resolve, reject) => {
			const server = http.createServer((req, res) => {
				this.answer(req, res).catch((err) => {
					this.log(`could not serve an embed: ${err}`);
					if (!res.headersSent) res.writeHead(500);
					res.end();
				});
			});
			this.server = server;
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.unref();
				resolve(this.external(`http://127.0.0.1:${(server.address() as AddressInfo).port}`).then((base) => (this.address = base.replace(/\/$/, ""))));
			});
		});
		this.base.catch(() => (this.base = undefined));
		return this.base;
	}

	private async answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const refuse = (code: number) => {
			res.writeHead(code);
			res.end();
		};
		// A name another site points at this computer (DNS rebinding) is no address of ours.
		if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? "")) return refuse(403);
		if (req.method !== "GET" && req.method !== "HEAD") return refuse(405);
		const [, id, ...rest] = (req.url ?? "").split(/[?#]/)[0].split("/");
		const grant = this.grants.get(id);
		if (!grant) return refuse(404);
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Referrer-Policy", "no-referrer");
		res.setHeader("X-Content-Type-Options", "nosniff");

		if (grant.file !== undefined) {
			res.setHeader("Access-Control-Allow-Origin", "*");
			return this.send(req, res, grant.file);
		}
		const [what, ...below] = rest;
		const text = (type: string, body: string | Buffer) => {
			res.writeHead(200, { "Content-Type": type });
			res.end(body);
		};
		if (PARTS.has(what)) return this.send(req, res, path.join(this.parts, what));
		if (grant.root !== undefined) {
			if (what !== "f") return refuse(404);
			let file: string;
			try {
				// Real paths, so no link leads out of the folder.
				const root = fs.realpathSync(grant.root);
				file = fs.realpathSync(path.join(root, ...below.map(decodeURIComponent)));
				if (!inside(root, file)) return refuse(403);
			} catch {
				return refuse(404);
			}
			// Without it the wheel would stop over the page instead of scrolling the chat.
			if (Object.hasOwn(PAGE, extension(file))) return text(PAGE.html, Buffer.concat([await fs.promises.readFile(file), Buffer.from(`<script src="/${id}/frame.js"></script>`)]));
			if (Object.hasOwn(CODE, extension(file))) res.setHeader("Access-Control-Allow-Origin", "*");
			return this.send(req, res, file);
		}
		if (what === "") return text(PAGE.html, grant.html ?? "");
		if (what === "info") {
			res.setHeader("Access-Control-Allow-Origin", "*");
			const all = await Promise.all(grant.media.map((m) => m.playable()));
			return text("application/json", JSON.stringify({ note: all.find((p) => p.note)?.note, codecs: all.map((p) => p.codecs).filter(Boolean).join("; ") }));
		}
		if (what === "m" && grant.media[Number(below[0])]) return this.send(req, res, (await grant.media[Number(below[0])].playable()).file);
		refuse(404);
	}

	/** Sends a file, or the part of it the player asked for. */
	private send(req: http.IncomingMessage, res: http.ServerResponse, file: string): void {
		const stat = fs.statSync(file, { throwIfNoEntry: false });
		if (!stat?.isFile()) {
			res.writeHead(404);
			res.end();
			return;
		}
		const range = parseRange(req.headers.range, stat.size);
		if (range === null) {
			res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
			res.end();
			return;
		}
		const { start, end } = range ?? { start: 0, end: stat.size - 1 };
		res.writeHead(range ? 206 : 200, {
			"Content-Type": typeOf(file),
			"Content-Length": end - start + 1,
			"Accept-Ranges": "bytes",
			...(range ? { "Content-Range": `bytes ${start}-${end}/${stat.size}` } : {}),
		});
		if (req.method === "HEAD" || stat.size === 0) {
			res.end();
			return;
		}
		// Big pieces: the 120 MB of Tern's module would take 1900 turns of the event loop in Node's 64 KB.
		const stream = fs.createReadStream(file, { start, end, highWaterMark: 1024 * 1024 });
		stream.on("error", () => res.destroy());
		// The player drops a request when it seeks.
		res.on("close", () => stream.destroy());
		stream.pipe(res);
	}
}

// ---- omp's output ----

const TEXT_VALUE = '"(?:[^"\\\\]|\\\\.)*"';
const EMBED_ROLE = '"role":"omp.embed"';
const EMBED = new RegExp(`("k":"web","p":\\{"role":"omp\\.embed","url":(${TEXT_VALUE}))(?:,"title":(${TEXT_VALUE}))?`, "g");
const TSP_START = "\x1b_tsp;";
/** Height of the box of an embed with only sound: the player's bar. */
const SOUND_HEIGHT = "72px";
/** omp cuts its messages below 64 KiB, so an open one longer than this will not end. */
const MAX_OPEN = 128 * 1024;

/**
 * The embeds in omp's output. The page finds an embed's box by its caption, so each address gets a caption of its
 * own: its title, with a number when another one has that title.
 */
export class EmbedNames {
	private readonly byName = new Map<string, string>();
	private readonly byUrl = new Map<string, string>();
	/** The box of each video and comparison; undefined for one that Tern sizes. */
	private readonly boxes = new Map<string, Size | undefined>();

	/** Caption and address of every embed so far. */
	all(): [string, string][] {
		return [...this.byName];
	}

	/** The embeds in `data` whose box depends on their file and is not known yet. */
	unmeasured(data: string): string[] {
		if (!data.includes(EMBED_ROLE)) return [];
		const urls = [...data.matchAll(EMBED)].map(([, , address]) => JSON.parse(address) as string);
		return [...new Set(urls)].filter((url) => hasShape(url) && !this.boxes.has(url));
	}

	measured(url: string, box: Size | undefined): void {
		this.boxes.set(url, box);
	}

	/**
	 * `data` with those captions and boxes, and the embeds new in it. `rest` is a message whose end has not come yet, to
	 * prepend to the next output; with `last` there is none. An embed that omp cuts in two messages is not found.
	 */
	read(data: string, last = false): { text: string; rest: string; added: [string, string][] } {
		const open = data.lastIndexOf(TSP_START);
		const whole = last || open < 0 || data.includes("\x1b\\", open) || data.length - open > MAX_OPEN ? data.length : open;
		const added: [string, string][] = [];
		const text = data.slice(0, whole).replace(EMBED, (_all, start: string, address: string, title = '""') => {
			const url: string = JSON.parse(address);
			let name = this.byUrl.get(url);
			if (name === undefined) {
				const wanted = (JSON.parse(title) as string).replace(/\s+/g, " ").trim() || fileName(url);
				name = wanted;
				for (let n = 2; this.byName.has(name); n++) name = `${wanted} (${n})`;
				this.byName.set(name, url);
				this.byUrl.set(url, name);
				added.push([name, url]);
			}
			// omp 19.9 tells Tern no size, and sound would get the large box of a page.
			const sound = /^file:/i.test(url) && mediaKind(url.split(/[?#]/)[0]) === "audio";
			const box = this.boxes.get(url);
			const size = sound ? `,"w":"100%","h":"${SOUND_HEIGHT}"` : box ? `,"w":"${box.width}px","h":"${box.height}px"` : "";
			return `${start},"title":${JSON.stringify(name)}${size}`;
		});
		return { text, rest: data.slice(whole), added };
	}
}

// A picture on a line of its own comes from omp with its bytes. One inside a `:::` block, a list or a table, and every
// `![](…)`, stays in the Markdown, and Tern's web build has no files to read it from. It does fetch web addresses, so
// those pictures get one.
const VALUE = `(?:${TEXT_VALUE}|[\\w.-]+)`;
/** The text of a Markdown node: a new node, more text for it, or other text. */
const MARKDOWN = new RegExp(
	`"id":(${TEXT_VALUE}),"k":"md","p":\\{(?:"\\w+":${VALUE},)*?"text":(${TEXT_VALUE})|\\["text",(${TEXT_VALUE}),"(append|replace)",(${TEXT_VALUE})|\\["set",(${TEXT_VALUE}),\\{(?:"\\w+":${VALUE},)*?"text":(${TEXT_VALUE})`,
	"g",
);
/** Code in a line, which comes first so that nothing in it counts, an `<img>` tag, or a Markdown picture. */
const PICTURE = /(`+)(?!`).*?[^`]\1(?!`)|(<img\b[^>]*?\ssrc\s*=\s*)(?:"([^"]*)"|'([^']*)')|(!\[[^\]]*\]\()(?:<([^<>]*)>|([^\s()]+))/gi;

/** Where a text that still grows ends. */
interface Tail {
	/** The marks that opened the code block it ends in. */
	fence?: string;
	/** Its last line. */
	line: string;
}

/** Gives the pictures in omp's Markdown addresses that Tern can fetch. */
export class MarkdownPictures {
	private readonly tails = new Map<string, Tail>();

	/** `address`: what to write for the source of a picture; undefined leaves it as it is. */
	constructor(private readonly address: (src: string) => string | undefined) {}

	/** `data`, whole messages of omp's output, with those addresses. */
	read(data: string): string {
		if (!data.includes('"text"')) return data;
		return data.replace(MARKDOWN, (all: string, node?: string, text?: string, grown?: string, how?: string, piece?: string, set?: string, reset?: string) => {
			const id = (node ?? grown ?? set)!;
			const wire = (text ?? piece ?? reset)!;
			// Text of another kind of node, such as code.
			if (node === undefined && !this.tails.has(id)) return all;
			const before = how === "append" ? this.tails.get(id)! : { line: "" };
			const plain: string = JSON.parse(wire);
			const shown = this.rewrite(id, plain, before);
			return shown === plain ? all : all.slice(0, -wire.length) + JSON.stringify(shown);
		});
	}

	private rewrite(id: string, text: string, { fence, line: start }: Tail): string {
		const lines = text.split("\n");
		const out = lines.map((piece, n) => {
			// Tern has the start of this line already.
			const had = n === 0 ? start : "";
			const line = had + piece;
			const marks = /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}|~{3,})(.*)$/.exec(line);
			const inCode = fence !== undefined;
			// The last line can still grow, so whether it opens or closes a block shows with the next piece.
			if (marks && n < lines.length - 1) {
				if (fence === undefined) fence = marks[1];
				else if (marks[1].startsWith(fence) && !marks[2].trim()) fence = undefined;
			}
			if (inCode || marks) return piece;
			return line
				.replace(PICTURE, (all: string, _code, tag?: string, double?: string, single?: string, open?: string, angled?: string, bare?: string, at = 0) => {
					const src = double ?? single ?? angled ?? bare;
					const address = src && at >= had.length ? this.address(src.replaceAll("&amp;", "&")) : undefined;
					if (!address) return all;
					return tag ? `${tag}"${address}"` : `${open}${address}`;
				})
				.slice(had.length);
		});
		this.tails.set(id, { fence, line: (lines.length > 1 ? "" : start) + lines.at(-1)! });
		return out.join("\n");
	}
}

/** The last part of an address, for a caption. */
function fileName(url: string): string {
	const name = url.split(/[?#]/)[0].split("/").filter(Boolean).at(-1) ?? url;
	try {
		return decodeURIComponent(name);
	} catch {
		return name;
	}
}
