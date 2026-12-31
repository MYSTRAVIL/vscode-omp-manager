import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type { IncomingMessage } from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";

// Tern's web renderer is a 120 MB WebAssembly module, too big for the extension package. It is
// downloaded on first use from Tern's release server into the extension's global storage and
// checked against the hashes below, so the webview only ever runs the build pinned here.

/**
 * The Tern web build Tern sessions run. A version can leave build.stencil.so again, as 0.9.61 did
 * (checked 2026-12-23), so check that both files of this one are still there before a release.
 */
export const TERN_VERSION = "1.0.7";
const BASE_URL = `https://build.stencil.so/web/tern/${TERN_VERSION}/`;

export interface TernAsset {
	name: string;
	size: number;
	sha256: string;
}

export const TERN_ASSETS: readonly TernAsset[] = [
	{ name: "stencil_tern_web.js", size: 127_624, sha256: "0bee51867003649c8d589498a375204b0138caa183d6ec0c779686f8049e505a" },
	{ name: "stencil_tern_web_bg.wasm", size: 123_243_835, sha256: "c5c6b38d5d66523ccd3f92529f7f9b5c07c584594875c781a72777dd235ee78d" },
];

/**
 * What this build answers omp's `hello` with, captured from it: the interface parts it draws. Taken when this
 * machine has not kept an answer of its own yet (`src/tern.ts`). Capture it again for a new version.
 */
export const TERN_HELLO = JSON.stringify({
	r: "hello",
	v: 1,
	term: "tern",
	ver: "0.1.0",
	kinds: (
		"col row card section rule spacer text md code diff ansi math image media web kv stats table tree json badge kbd icon spinner shimmer elapsed " +
		"progress rate list item tabs editor input button status seg overlay toast rows picker prefs tool checklist agent chart meter block effort " +
		"select switch slider field otp buttons avatar avatars breadcrumb pager empty skeleton calendar date menu menubar nav split scroll carousel " +
		"message attachment trace stacktrace shell suggestions questions doc el"
	).split(" "),
	features: (
		"blobs settle adopt dock reduce-motion aside scroll styles flow font pace tray annotate window jobs inline hold hibernate links picker-tap"
	).split(" "),
	apc: 65536,
	credits: 2,
});

export type AssetState = "ok" | "missing" | "corrupt";

async function sha256(file: string): Promise<string> {
	const hash = crypto.createHash("sha256");
	// In big pieces: each waits for its turn on the event loop, and with the default 64 KB the 120 MB module
	// took 1900 turns, two seconds and more beside the first scan of the sessions.
	await pipeline(fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024 }), hash);
	return hash.digest("hex");
}

/**
 * Names the asset files in `dir` by their pinned hash, size and time, so that files checked once are known
 * again without hashing them. Undefined when one is missing.
 */
export function assetStamp(dir: string): string | undefined {
	try {
		return TERN_ASSETS.map(({ name, sha256 }) => {
			const { size, mtimeMs } = fs.statSync(path.join(dir, name));
			return `${sha256}:${size}:${mtimeMs}`;
		}).join(" ");
	} catch {
		return undefined;
	}
}

/** Whether `file` is `asset`: the size first, so a partial download costs no hashing. */
export async function checkAsset(file: string, asset: TernAsset): Promise<AssetState> {
	let size: number;
	try {
		size = fs.statSync(file).size;
	} catch {
		return "missing";
	}
	if (size !== asset.size) return "corrupt";
	return (await sha256(file)) === asset.sha256 ? "ok" : "corrupt";
}

/** GET `url`, following redirects. VS Code routes `https` through the user's proxy settings. */
function get(url: string, signal: AbortSignal, redirects = 5): Promise<IncomingMessage> {
	// Not Promise.withResolvers: VS Code 1.90's extension host runs Node 20.
	return new Promise((resolve, reject) => {
		const req = https.get(url, { signal }, (res) => {
			const status = res.statusCode ?? 0;
			if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
				res.resume();
				resolve(get(new URL(res.headers.location, url).toString(), signal, redirects - 1));
				return;
			}
			if (status !== 200) {
				res.resume();
				reject(new Error(`${url} answered HTTP ${status}`));
				return;
			}
			resolve(res);
		});
		req.on("error", reject);
	});
}

/**
 * Downloads `asset` into `dir`, hashing as it goes; the file appears only once it matches. Each
 * download writes a file of its own, since windows that start together download at the same time.
 */
async function download(dir: string, asset: TernAsset, signal: AbortSignal, onBytes: (n: number) => void): Promise<void> {
	const target = path.join(dir, asset.name);
	const part = `${target}.${process.pid}-${crypto.randomUUID()}${PART}`;
	const res = await get(BASE_URL + asset.name, signal);
	const hash = crypto.createHash("sha256");
	res.on("data", (chunk: Buffer) => {
		hash.update(chunk);
		onBytes(chunk.length);
	});
	try {
		await pipeline(res, fs.createWriteStream(part), { signal });
		const got = hash.digest("hex");
		if (got !== asset.sha256) throw new Error(`${asset.name} from ${BASE_URL} does not match the pinned SHA-256 (got ${got})`);
		try {
			fs.renameSync(part, target);
		} catch {
			// Another window put its copy in place first, and a webview may hold it open.
		}
	} finally {
		fs.rmSync(part, { force: true });
	}
	if ((await checkAsset(target, asset)) !== "ok") throw new Error(`${asset.name} did not arrive whole`);
}

const PART = ".part";
// A download older than this was cut off (VS Code closed during it).
const STALE_PART_MS = 60 * 60 * 1000;

/** Whether version `a` (`x.y.z`) is older than `b`; false for names that are no version. */
export function olderVersion(a: string, b: string): boolean {
	const parse = (v: string) => (/^\d+(\.\d+)*$/.test(v) ? v.split(".").map(Number) : undefined);
	const pa = parse(a);
	const pb = parse(b);
	if (!pa || !pb) return false;
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d) return d < 0;
	}
	return false;
}

// Windows go on with the omp-manager they started with until they reload, and with its Tern version. So an
// older version stays this long after a newer one first saw it. The file in its folder has the time.
const KEEP_OLD_MS = 14 * 24 * 60 * 60 * 1000;
const SUPERSEDED = "superseded";

/** Removes the folders under `root` of older Tern versions that no window should still use. */
export function removeOldVersions(root: string, now = Date.now()): void {
	const tern = path.join(root, "tern");
	// After a downgrade this version is in use again.
	fs.rmSync(path.join(tern, TERN_VERSION, SUPERSEDED), { force: true });
	for (const name of fs.readdirSync(tern)) {
		if (!olderVersion(name, TERN_VERSION)) continue;
		const dir = path.join(tern, name);
		const mark = path.join(dir, SUPERSEDED);
		try {
			if (!fs.existsSync(mark)) fs.writeFileSync(mark, "");
			else if (now - fs.statSync(mark).mtimeMs > KEEP_OLD_MS) fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// Another window removes it too, or holds a file of it open. The next window tries again.
		}
	}
}

export interface EnsureOptions {
	signal: AbortSignal;
	/** Reports download progress as a fraction of all bytes still to fetch, when anything needs fetching. */
	onProgress?: (done: number, total: number) => void;
}

/**
 * The folder holding the pinned Tern assets under `root` (the extension's global storage), after
 * downloading any that are missing or do not match.
 */
export async function ensureTernAssets(root: string, { signal, onProgress }: EnsureOptions): Promise<string> {
	const dir = path.join(root, "tern", TERN_VERSION);
	fs.mkdirSync(dir, { recursive: true });
	for (const name of fs.readdirSync(dir)) {
		if (!name.endsWith(PART)) continue;
		const file = path.join(dir, name);
		try {
			if (Date.now() - fs.statSync(file).mtimeMs > STALE_PART_MS) fs.rmSync(file, { force: true });
		} catch {
			// Gone already, or another window is writing it.
		}
	}
	const needed: TernAsset[] = [];
	for (const asset of TERN_ASSETS) if ((await checkAsset(path.join(dir, asset.name), asset)) !== "ok") needed.push(asset);
	if (needed.length) {
		const total = needed.reduce((n, a) => n + a.size, 0);
		let done = 0;
		onProgress?.(0, total);
		for (const asset of needed) {
			await download(dir, asset, signal, (n) => {
				done += n;
				onProgress?.(done, total);
			});
		}
	}
	return dir;
}
