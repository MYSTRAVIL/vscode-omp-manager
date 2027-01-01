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
// and audio, pictures one at a time (`a.png`, `looks/*.webp`, `a.png?set=b.png|c.png`), a slider for
// `a.png?vs=b.png`, and HTML files as they are.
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
const PARTS = new Set(["embed.css", "frame.js", "notes.js", "player.js", "compare.js", "set.js"]);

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

/** What an embed's address names, as written: a file, and the second one of a comparison or the others of a set. */
interface Named {
	file: string;
	versus?: string;
	set?: string[];
}

/** The files a `file:` address names, with `?vs=` or `?set=`. */
export function parseEmbedUrl(url: string): Named {
	const parsed = new URL(url);
	// Another machine's share: opening it would send the user's Windows login there.
	if (parsed.protocol !== "file:" || parsed.host) throw new Error("not a file on this computer");
	const file = fileURLToPath(parsed);
	const [, how, others] = /^\?(vs|set)=(.+)$/s.exec(parsed.search) ?? [];
	if (others === undefined) return { file };
	let names = others;
	try {
		names = decodeURIComponent(others);
	} catch {
		// Not encoded: a name with a percent sign.
	}
	const plain = (name: string) => (/^file:/i.test(name) ? fileURLToPath(name) : name);
	if (how === "vs") return { file, versus: plain(names) };
	return { file, set: names.split("|").map((name) => name.trim()).filter(Boolean).map(plain) };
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

/** Whether a name stands for all pictures like it, such as `looks/*`. */
const isPattern = (file: string) => path.basename(file).includes("*");

/** The pictures shown in one set at most. */
const MAX_SET = 200;

/** `file`, or the pictures it stands for when its last part has a `*`, by name with numbers in order. */
function matching(file: string): string[] {
	const pattern = path.basename(file);
	if (!isPattern(file)) return [file];
	const like = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
	const dir = path.dirname(file);
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	return names.filter((name) => like.test(name) && mediaKind(name) === "image").sort((a, b) => a.localeCompare(b, "en", { numeric: true })).map((name) => path.join(dir, name));
}

/** `name` of an embed's second or later file: from the session's folder, else beside the first file. */
function besides(name: string, cwd: string, first: string): string {
	const fromCwd = path.resolve(cwd, name);
	const besideIt = path.resolve(path.dirname(first), name);
	if (isPattern(name)) return matching(fromCwd).length ? fromCwd : besideIt;
	return existing(fromCwd) ?? existing(besideIt) ?? fromCwd;
}

/** All pictures of a set. */
const setFiles = (first: string, others: string[], cwd: string) => [...new Set([first, ...others.map((name) => besides(name, cwd, first))].flatMap(matching))].slice(0, MAX_SET);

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
	/** Frames per second, when they all last equally long. */
	fps?: number;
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
	r_frame_rate?: string;
	avg_frame_rate?: string;
}

async function probeFile(file: string, timeout = 30_000): Promise<Probe> {
	const entries = "format=format_name:stream=codec_type,codec_name,width,height,sample_aspect_ratio,r_frame_rate,avg_frame_rate:stream_side_data=rotation";
	const out = JSON.parse(await run("ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-show_entries", entries, "-of", "json", file], timeout));
	const stream = (type: string) => (out.streams as Stream[] | undefined)?.find((s) => s.codec_type === type);
	const video = stream("video");
	return { format: out.format?.format_name ?? "", video: video?.codec_name, audio: stream("audio")?.codec_name, size: video && shownSize(video), fps: video && evenRate(video) };
}

function evenRate({ r_frame_rate, avg_frame_rate }: Stream): number | undefined {
	const [rate, average] = [r_frame_rate, avg_frame_rate].map((text) => {
		const [n, d] = (text ?? "").split("/").map(Number);
		return n / d;
	});
	// The average of a short clip is off by a part of a frame.
	return rate > 0 && Number.isFinite(rate) && Math.abs(rate - average) < rate * 0.01 ? rate : undefined;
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
/** The bar with buttons under a comparison or a picture, and the width it needs. */
const BAR = 39;
const PICTURE_MIN_WIDTH = 400;
const COMPARE_MIN_WIDTH = 540;
/** The row of small pictures of a set. */
const STRIP = 64;
/** Output waits for this, so it is short. */
const MEASURE_MS = 1500;

/** The box for a picture of `size`: its shape, at most `BOX`, and not larger than the picture itself unless the buttons need it. `below`: the height of what stands under the picture, which needs `least` width. */
export function boxOf(size: Size, below = 0, least = MIN_WIDTH): Size {
	const scale = Math.min(BOX.width / size.width, BOX.height / size.height, Math.max(1, MIN_WIDTH / size.width));
	const width = Math.round(size.width * scale);
	const height = Math.round(size.height * scale);
	return below ? { width: Math.max(width, least), height: height + below } : { width, height };
}

/** Whether the `file:` address of an embed shows something with a shape of its own. */
const hasShape = (url: string) => {
	const file = url.split(/[?#]/)[0];
	return /^file:/i.test(file) && (isPattern(file) || ["video", "image"].includes(mediaKind(file) ?? ""));
};

/** A media file as VS Code can play it. */
interface Playable {
	file: string;
	/** What the player tells the user. */
	note?: string;
	/** For the message when it does not play after all. */
	codecs?: string;
	fps?: number;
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
	/** A page of ours, which may add notes to the user's message. */
	own: boolean;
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
		return { src: `${await this.add(grant)}/${at}`, media, sound, own: grant.html !== undefined };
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
		let named: Named;
		try {
			named = parseEmbedUrl(url);
		} catch {
			return undefined;
		}
		const first = existing(named.file) ?? named.file;
		const isPicture = (isPattern(first) || mediaKind(first) === "image") && named.versus === undefined;
		const files = isPicture ? setFiles(first, named.set ?? [], cwd) : [first];
		const file = files[0];
		if (file === undefined || !fs.existsSync(file)) return undefined;
		const probe = await probeFile(file, MEASURE_MS).catch((err) => {
			this.log(`cannot measure ${file}: ${err}`);
			return undefined;
		});
		const size = probe?.size ?? USUAL;
		if (isPicture) return boxOf(size, BAR + (files.length > 1 ? STRIP : 0), PICTURE_MIN_WIDTH);
		return named.versus !== undefined ? boxOf(size, BAR, COMPARE_MIN_WIDTH) : boxOf(size);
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

		let named: Named;
		try {
			named = parseEmbedUrl(url);
		} catch (err) {
			return say(`Cannot show ${url}: ${err instanceof Error ? err.message : err}.`);
		}
		const file = existing(named.file) ?? named.file;
		const files = named.versus !== undefined ? [file, besides(named.versus, cwd, file)] : setFiles(file, named.set ?? [], cwd);
		if (!files.length) return say(`No picture matches ${file}`);
		const missing = files.find((f) => !fs.statSync(f, { throwIfNoEntry: false })?.isFile());
		if (missing) return say(`File not found: ${missing}`);
		const names = files.map((f) => path.basename(f));
		const kinds = files.map(mediaKind);
		// How a note names them: as a reply would.
		const paths = ` data-names="${escapeHtml(JSON.stringify(files.map((f) => (inside(cwd, f) ? path.relative(cwd, f) : f).replaceAll("\\", "/"))))}"`;
		const status = '<p class="note" role="status" hidden></p>';

		if (named.versus !== undefined) {
			const [a, b] = kinds;
			if (!a || a !== b || a === "audio") return say(`Can only compare two pictures or two videos, not ${names.join(" and ")}.`);
			const figures = names.map((name, n) => `<figure><${a === "image" ? `img src="m/${n}" alt=""` : `video src="m/${n}" preload="auto" playsinline`}>${a === "image" ? "" : "</video>"}<figcaption>${escapeHtml(name)}</figcaption></figure>`).join("");
			return page(names.join(" and "), `<body class="compare ${a}"${paths}><main class="slider" tabindex="0">${figures}<div class="handle"></div></main>${status}<nav></nav><script src="notes.js"></script><script src="compare.js"></script>`, files, [a, a]);
		}
		const [kind] = kinds;
		if (kind === "image" || files.length > 1) {
			const other = names[kinds.findIndex((k) => k !== "image")];
			if (other) return say(`A set shows only pictures, not ${other}.`);
			const strip = files.length > 1 ? `<div class="strip">${names.map((name, n) => `<button type="button" title="${escapeHtml(name)}"><img src="m/${n}" alt="${escapeHtml(name)}" loading="lazy"></button>`).join("")}</div>` : "";
			return page(names.length > 1 ? `${names.length} pictures` : names[0], `<body class="set"${paths}><main tabindex="0"><img alt=""></main>${strip}<nav></nav><script src="notes.js"></script><script src="set.js"></script>`, files, kinds as MediaKind[]);
		}
		if (kind === "video" || kind === "audio") {
			return page(names[0], `<body class="${kind}"${paths}><${kind} controls playsinline preload="metadata" src="m/0" aria-label="${escapeHtml(names[0])}"></${kind}><div class="tools"></div>${status}<script src="notes.js"></script><script src="player.js"></script>`, files, [kind]);
		}
		const ext = extension(file);
		if (!Object.hasOwn(PAGE, ext) && !TEXT.has(ext)) return say(`VS Code cannot show ${names[0]} here.`);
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
		let fps: number | undefined;
		try {
			const probe = await probeFile(file);
			fps = probe.fps;
			codecs = [probe.video, probe.audio].filter(Boolean).join(", ");
			const how = conversion(file, probe);
			if (!how) return { file, codecs, fps };
			const out = path.join(this.cache, `${key}.${how.ext}`);
			if (fs.existsSync(out)) return { file: out, codecs, fps };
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
			return { file: out, codecs, fps };
		} catch (err) {
			const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
			this.log(`cannot check or convert ${file}: ${missing ? "ffmpeg is not on the PATH" : err}`);
			if (["mp3", "wav", "flac", "webm"].includes(extension(file))) return { file, codecs, fps };
			return { file, codecs, fps, note: missing ? "VS Code plays no AAC sound. With ffmpeg on the PATH, omp-manager converts it." : "The sound could not be converted, so this may play silent." };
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
			return text("application/json", JSON.stringify({ note: all.find((p) => p.note)?.note, codecs: all.map((p) => p.codecs).filter(Boolean).join("; "), fps: all.map((p) => p.fps ?? null) }));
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

const TEXT_VALUE = '"(?:[^"\\\\\\x1b]|\\\\.)*"';
const EMBED_ROLE = '"role":"omp.embed"';
const EMBED = new RegExp(`("k":"web","p":\\{"role":"omp\\.embed","url":(${TEXT_VALUE}))(?:,"title":(${TEXT_VALUE}))?`, "g");
const TSP_START = "\x1b_tsp;";
/** Height of the box of an embed with only sound: the player's bar. */
const SOUND_HEIGHT = "72px";
/** omp sends its messages in pieces below 64 KiB, so an open one longer than this will not end. */
const MAX_OPEN = 128 * 1024;
/** Characters in a piece: below Tern's limit of 65 536 bytes, whatever they take. */
const PIECE = 16_000;

/**
 * omp's output with every message whole. omp sends a large one, such as the chat of a restored session, in pieces
 * (`c=<number>;`, and `m=1;` on all but the last), and a text can run across them.
 */
export class WholeMessages {
	/** A message whose end has not come yet. */
	private rest = "";
	/** The pieces so far of the message that comes in several, and its number. */
	private pieces: string[] = [];
	private number: string | undefined;

	/** `data` up to the last whole message. With `last` nothing more comes. */
	read(data: string, last = false): string {
		data = this.rest + data;
		const open = data.lastIndexOf(TSP_START);
		const whole = last || open < 0 || data.includes("\x1b\\", open) || data.length - open > MAX_OPEN ? data.length : open;
		this.rest = data.slice(whole);
		data = data.slice(0, whole);
		if (this.number === undefined && !data.includes(";m=1;")) return data;
		return data.replace(/\x1b_tsp;f;c=([^;\x1b]*);(m=1;)?([^\x1b]*)\x1b\\/g, (_all, number: string, more: string | undefined, piece: string) => {
			// Tern drops a message that another one interrupts.
			if (number !== this.number) this.pieces = [];
			this.number = number;
			this.pieces.push(piece);
			if (more) return "";
			const body = this.pieces.join("");
			this.pieces = [];
			this.number = undefined;
			return `${TSP_START}f;${body}\x1b\\`;
		});
	}
}

/** `data`, whole messages, with the large ones in pieces again, as Tern takes them. */
export function inPieces(data: string): string {
	if (data.length <= PIECE) return data;
	return data.replace(/\x1b_tsp;f;([^\x1b]*)\x1b\\/g, (all: string, body: string) => {
		if (body.length <= PIECE) return all;
		const pieces: string[] = [];
		for (let at = 0; at < body.length; ) {
			let end = Math.min(at + PIECE, body.length);
			// Not where the next piece would read as a parameter (`x=1;`), nor inside a character of two units.
			while (end < body.length && end > at + 1 && /[\w\-\udc00-\udfff]/.test(body[end])) end--;
			if (end === at + 1) end = Math.min(at + PIECE, body.length);
			pieces.push(body.slice(at, end));
			at = end;
		}
		return pieces.map((piece, n) => `${TSP_START}f;c=e;${n < pieces.length - 1 ? "m=1;" : ""}${piece}\x1b\\`).join("");
	});
}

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

	/** `data`, whole messages, with those captions and boxes, and the embeds new in it. */
	read(data: string): { text: string; added: [string, string][] } {
		const added: [string, string][] = [];
		const text = data.replace(EMBED, (_all, start: string, address: string, title = '""') => {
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
		return { text, added };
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

/** The text in omp's input box and where its cursor is, from what omp tells Tern. Undefined while it shows none. */
export class Draft {
	private id: string | undefined;
	/** Another field has the keyboard, such as the search in omp's settings. */
	private busy = false;
	private text = "";
	private cursor = 0;

	/** @param data whole messages of omp's output */
	read(data: string): void {
		if (!Draft.TELLS.test(data)) return;
		for (const [, json] of data.matchAll(/\x1b_tsp;[a-z]+;([^\x1b]*)\x1b\\/g)) {
			if (!Draft.TELLS.test(json)) continue;
			let message: { ops?: unknown[][] };
			try {
				message = JSON.parse(json);
			} catch {
				continue;
			}
			if (!Array.isArray(message.ops)) this.find(message);
			else for (const op of message.ops) this.apply(op);
		}
	}

	private static readonly INPUT = "composer/line/input";
	/** In messages that can matter; most of omp's output is none. */
	private static readonly TELLS = /composer\/line\/input"|\["(?:del|focus)",/;

	private find(node: unknown): void {
		if (Array.isArray(node)) for (const child of node) this.find(child);
		else if (node && typeof node === "object") {
			const { id, k, p } = node as { id?: unknown; k?: unknown; p?: { text?: unknown; cursor?: unknown } };
			if (k === "editor" && typeof id === "string" && id.endsWith(Draft.INPUT)) {
				this.id = id;
				this.text = typeof p?.text === "string" ? p.text : "";
				this.cursor = typeof p?.cursor === "number" ? p.cursor : this.text.length;
			} else for (const child of Object.values(node)) if (child && typeof child === "object") this.find(child);
		}
	}

	private apply([op, id, ...rest]: unknown[]): void {
		if (op === "add") return this.find(rest);
		// None when omp only looks for keys; whether it takes the text then shows after.
		if (op === "focus") this.busy = typeof id === "string" && !id.endsWith(Draft.INPUT);
		if (this.id === undefined || typeof id !== "string") return;
		if (op === "del" && (id === this.id || this.id.startsWith(`${id}/`))) this.id = undefined;
		if (id !== this.id) return;
		if (op === "text") this.text = (rest[0] === "append" ? this.text : "") + String(rest[1]);
		else if (op === "splice") this.text = this.text.slice(0, Number(rest[0])) + String(rest[2]) + this.text.slice(Number(rest[0]) + Number(rest[1]));
		else if (op === "set") {
			const { text, cursor } = rest[0] as { text?: unknown; cursor?: unknown };
			if (typeof text === "string") this.text = text;
			if (typeof cursor === "number") this.cursor = cursor;
		}
	}

	/** `line` with the breaks that keep it a line of its own at the cursor; undefined when omp's input box is away or another field has the keyboard. `open`: the user goes on writing on it. */
	placed(line: string, open = false): string | undefined {
		if (this.id === undefined || this.busy) return undefined;
		const before = this.text.slice(0, this.cursor);
		const after = this.text.slice(this.cursor);
		return `${before && !before.endsWith("\n") ? "\n" : ""}${line}${open || after.startsWith("\n") ? "" : "\n"}`;
	}

	has(line: string): boolean {
		return this.id !== undefined && this.text.includes(line);
	}
}

/** What a page of ours noted, as one line without anything a terminal would obey. */
export const noteLine = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").slice(0, 2000);

/** The last part of an address, for a caption. */
function fileName(url: string): string {
	const name = url.split(/[?#]/)[0].split("/").filter(Boolean).at(-1) ?? url;
	try {
		return decodeURIComponent(name);
	} catch {
		return name;
	}
}
