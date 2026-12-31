import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import * as vscode from "vscode";
import { isWithin, normPath, sessionsDir } from "./config";
import { log } from "./log";
import { DirWatcher } from "./watch";

export interface SessionInfo {
	id: string;
	file: string;
	cwd: string;
	/** Shown in lists; a placeholder when the session is empty. */
	title: string;
	/** No title and no prompt yet. Lists skip these unless `omp.sessions.showEmpty` is on. */
	empty: boolean;
	/** The first prompt on one line, cut like a title; absent when there is none. `omp.sessions.hidePrompts` matches it. */
	prompt?: string;
	created: number;
	modified: number;
	/**
	 * Id of the session this file continues (header `continuationOf`, omp 18.13.2+): omp
	 * moved the conversation here because another process held or rewrote the old file.
	 */
	continuationOf?: string;
}

interface CacheEntry {
	mtimeMs: number;
	info: SessionInfo | null;
}

/** What the first scan of a window found, in a file for the next window. */
interface KeptIndex {
	version: string;
	root: string;
	sessions: { mtimeMs: number; info: SessionInfo }[];
}

// The title and session header are the first two lines. Title lines are padded so omp can
// rewrite them in place. The first prompt follows within a few KB, or since omp 19.8.6 after a
// record of the system prompt: 77 KB in at the median, 553 KB at most in 318 sessions. A head
// without a prompt is read on in these steps.
const HEAD_BYTES = [16 * 1024, 256 * 1024, 1024 * 1024];
const FIRST_PROMPT_RE = /"role":"user","content":\[\{"type":"text","text":"((?:[^"\\]|\\.)*)/;
const DEBOUNCE_MS = 1000;
// The longest a change waits while further changes keep restarting the debounce.
const MAX_WAIT_MS = 2000;
// A full scan yields to the event loop after this long. Most files cost a stat and a 16 KB read,
// but one on a cold disk, or one read on to its first prompt, takes many times that.
const SCAN_SLICE_MS = 10;
const EMPTY_TITLE = "(empty session)";

/** The start of `file`, read on in the steps of HEAD_BYTES until `enough` accepts it or the file ends. */
function readHead(file: string, enough: (head: string) => boolean): string {
	const fd = fs.openSync(file, "r");
	try {
		const { size } = fs.fstatSync(fd);
		let bytes = Buffer.alloc(0);
		for (const step of HEAD_BYTES) {
			const next = Buffer.allocUnsafe(Math.min(step, size));
			bytes.copy(next);
			const n = fs.readSync(fd, next, bytes.length, next.length - bytes.length, bytes.length);
			bytes = next.subarray(0, bytes.length + n);
			const head = bytes.toString("utf8");
			if (step >= size || step === HEAD_BYTES.at(-1) || enough(head)) return head;
		}
		return "";
	} finally {
		fs.closeSync(fd);
	}
}

function oneLine(text: string, max = 120): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Title, header, and first prompt from a session file's head; null for foreign files. `known`: what
 * an earlier read of this file found. A session's first prompt never changes, so with one in
 * `known` the read stops at the title and header.
 */
export function parseSession(file: string, mtimeMs: number, known?: SessionInfo | null): SessionInfo | null {
	const head = readHead(file, (h) => {
		if (!h.includes('"type":"session"') || (known?.prompt && h.includes(`"id":${JSON.stringify(known.id)}`))) return true;
		// A prompt cut off by the end of what was read could be too short for a title.
		const m = FIRST_PROMPT_RE.exec(h);
		return !!m && m.index + m[0].length < h.length;
	});
	let title = "";
	let header: { id?: unknown; cwd?: unknown; timestamp?: unknown; title?: unknown; continuationOf?: unknown } | undefined;
	for (const line of head.split("\n", 3)) {
		try {
			const entry = JSON.parse(line);
			if (entry?.type === "title" && typeof entry.title === "string") title = entry.title;
			else if (entry?.type === "session") header = entry;
		} catch {
			// partial or foreign line
		}
	}
	if (!header || typeof header.id !== "string" || typeof header.cwd !== "string") return null;
	if (!title && typeof header.title === "string") title = header.title;
	// Read even for titled sessions: a rename must not change which ones hidePrompts hides.
	let prompt = "";
	const m = FIRST_PROMPT_RE.exec(head);
	if (known?.prompt && known.id === header.id) prompt = known.prompt;
	else if (m) {
		try {
			prompt = oneLine(JSON.parse(`"${m[1]}"`));
		} catch {
			prompt = oneLine(m[1]);
		}
	}
	// Untitled sessions fall back to the first prompt; sessions without one are empty.
	title = title ? oneLine(title) : prompt;
	const created = typeof header.timestamp === "string" ? Date.parse(header.timestamp) : NaN;
	return {
		id: header.id,
		file,
		cwd: header.cwd,
		title: title || EMPTY_TITLE,
		empty: !title,
		...(prompt ? { prompt } : {}),
		created: Number.isFinite(created) ? created : mtimeMs,
		modified: mtimeMs,
		...(typeof header.continuationOf === "string" ? { continuationOf: header.continuationOf } : {}),
	};
}

/** `text` with every run of other characters than letters and digits as one dash, as far as omp's bucket names keep a path. */
const dashed = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/**
 * Whether omp's name for a session bucket can stand for `folder` or a folder in it. The name is the
 * session's folder with dashes for separators, from the home folder on when it is in there:
 * `--D--work-app--`, `-Documents-app`. Folders whose names differ in such characters look alike.
 */
export function bucketMayHold(bucket: string, folder: string, home = os.homedir()): boolean {
	const name = dashed(bucket);
	const paths = isWithin(folder, home) ? [folder, path.relative(home, folder)] : [folder];
	return paths.map(dashed).some((p) => p !== "" && (name === p || name.startsWith(`${p}-`)));
}

export interface SessionIndexOptions {
	root?: string;
	/** Folders whose sessions the first scan reads first. */
	first?: () => readonly string[];
	/**
	 * Where to keep what was read for the next window, which then reads only the sessions that changed:
	 * a stat each instead of a read each. A file of another `version` does not count, since this one may
	 * find other things in a session.
	 */
	keep?: { file: string; version: string };
	debounceMs?: number;
	maxWaitMs?: number;
}

/**
 * Index of top-level omp sessions (`<root>/<bucket>/*.jsonl`). Subagent transcripts
 * live in per-session subdirectories and are skipped. Like omp, a transcript may be a
 * symlink, but a bucket that is a symlink is not traversed.
 *
 * `ensure()` scans everything once, in slices, so hundreds of sessions do not block the
 * extension host; `ready()` is there sooner, with the sessions of the folders that matter most.
 * After that the watcher names each changed file, and only those are
 * re-read. Every running omp appends to its session about once a second, so a full
 * rescan per change would cost time proportional to the whole history.
 */
export class SessionIndex implements vscode.Disposable {
	private readonly root: string;
	/** `root` with links resolved; set on the first symlinked transcript. */
	private realRoot: string | undefined;
	private readonly first: () => readonly string[];
	private readonly keep: SessionIndexOptions["keep"];
	private readonly debounceMs: number;
	private readonly maxWaitMs: number;
	// Keyed by normPath(file).
	private readonly cache = new Map<string, CacheEntry>();
	private sorted: SessionInfo[] | undefined;
	/** The first full scan; set once `ensure()` is called. */
	private scanned: Promise<void> | undefined;
	private readonly firstRead: Promise<void>;
	private resolveFirst!: () => void;
	// Scans and flushes run one at a time, so a rescan never races the first scan.
	private queue: Promise<unknown> = Promise.resolve();
	private readonly pending = new Set<string>();
	private everything = false;
	private readonly watcher: DirWatcher;
	private debounce: NodeJS.Timeout | undefined;
	/** When the changes now waiting are read at the latest. */
	private due: number | undefined;
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;

	constructor(opts: SessionIndexOptions = {}) {
		this.root = opts.root ?? sessionsDir();
		this.first = opts.first ?? (() => []);
		this.keep = opts.keep;
		// Not Promise.withResolvers: VS Code 1.90's extension host runs Node 20.
		this.firstRead = new Promise((resolve) => (this.resolveFirst = resolve));
		this.debounceMs = opts.debounceMs ?? DEBOUNCE_MS;
		this.maxWaitMs = opts.maxWaitMs ?? MAX_WAIT_MS;
		// A new omp install has no sessions folder yet; the watcher waits for it.
		this.watcher = new DirWatcher(this.root, (name) => this.onFsEvent(name), { recursive: true, log: (m) => log.warn(m) });
	}

	private onFsEvent(name: string | null): void {
		if (name === null) {
			this.everything = true;
		} else {
			const parts = name.split(/[\\/]/);
			// A bucket directory itself changed (created, renamed, deleted): its files may go unreported.
			if (parts.length === 1) this.everything = true;
			else if (parts.length === 2 && parts[1].endsWith(".jsonl")) this.pending.add(path.join(this.root, ...parts));
			else return;
		}
		clearTimeout(this.debounce);
		const now = Date.now();
		this.due ??= now + this.maxWaitMs;
		this.debounce = setTimeout(
			() => {
				this.due = undefined;
				void this.run(() => this.flush());
			},
			Math.min(this.debounceMs, Math.max(0, this.due - now)),
		);
	}

	private run<T>(job: () => Promise<T>): Promise<T> {
		const next = this.queue.then(job);
		this.queue = next.catch(() => undefined);
		return next;
	}

	private async flush(): Promise<void> {
		const files = [...this.pending];
		this.pending.clear();
		const everything = this.everything;
		this.everything = false;
		// Nothing has been listed yet, so the first scan reads these anyway.
		if (!this.scanned) return;
		let dirty = false;
		if (everything) dirty = await this.scan();
		else for (const file of files) dirty = this.update(file) || dirty;
		if (!dirty) return;
		this.sorted = undefined;
		this.changed.fire();
	}

	/** Re-reads one session file. Returns whether the listing changed. */
	private update(file: string): boolean {
		const key = normPath(file);
		let mtimeMs: number;
		try {
			const stat = fs.statSync(file);
			if (!stat.isFile() || this.isAlias(file)) return this.cache.delete(key);
			mtimeMs = stat.mtimeMs;
		} catch {
			return this.cache.delete(key);
		}
		const cached = this.cache.get(key);
		if (cached?.mtimeMs === mtimeMs) return false;
		let info: SessionInfo | null = null;
		try {
			info = parseSession(file, mtimeMs, cached?.info);
		} catch {
			// unreadable; retried on the next change
		}
		this.cache.set(key, { mtimeMs, info });
		// A foreign file that stays foreign does not change what is listed.
		return !!(info || cached?.info);
	}

	/**
	 * A symlink to a transcript in another bucket, which is listed under its own path. omp
	 * lists such a pair once. Throws when the link is broken.
	 */
	private isAlias(file: string): boolean {
		if (!fs.lstatSync(file).isSymbolicLink()) return false;
		this.realRoot ??= fs.realpathSync(this.root);
		const rel = path.relative(this.realRoot, fs.realpathSync(file));
		const parts = rel.split(path.sep);
		return parts.length === 2 && parts[0] !== ".." && !path.isAbsolute(rel) && parts[1].endsWith(".jsonl");
	}

	/**
	 * Full scan of every bucket, the ones for `first` before the others, yielding between slices.
	 * `ready()` resolves in between, at once when no bucket is for `first`: a new project must not wait
	 * for the history of all others. Returns whether the listing changed.
	 */
	private async scan(first: readonly string[] = []): Promise<boolean> {
		const seen = new Set<string>();
		let dirty = false;
		let slice = performance.now();
		let buckets: fs.Dirent[];
		try {
			buckets = fs.readdirSync(this.root, { withFileTypes: true });
		} catch {
			buckets = [];
		}
		let ahead = 0;
		if (first.length) {
			const matters = (b: fs.Dirent) => first.some((folder) => bucketMayHold(b.name, folder));
			const [now, later] = [buckets.filter(matters), buckets.filter((b) => !matters(b))];
			ahead = now.length;
			buckets = [...now, ...later];
		}
		for (const [i, bucket] of buckets.entries()) {
			if (first.length && i === ahead) {
				this.sorted = undefined;
				this.resolveFirst();
				await setImmediate();
			}
			if (!bucket.isDirectory()) continue;
			const dir = path.join(this.root, bucket.name);
			let entries: fs.Dirent[];
			try {
				entries = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				// A symlink's target is checked in update(); omp lists links that resolve to a file.
				if (!(entry.isFile() || entry.isSymbolicLink()) || !entry.name.endsWith(".jsonl")) continue;
				const file = path.join(dir, entry.name);
				seen.add(normPath(file));
				dirty = this.update(file) || dirty;
				if (performance.now() - slice > SCAN_SLICE_MS) {
					await setImmediate();
					slice = performance.now();
				}
			}
		}
		for (const key of this.cache.keys()) {
			if (!seen.has(key)) dirty = this.cache.delete(key) || dirty;
		}
		return dirty;
	}

	/** Resolves once the first full scan is done; starts it on the first call. */
	ensure(): Promise<void> {
		this.scanned ??= this.run(async () => {
			this.recall();
			const dirty = await this.scan(this.first());
			this.sorted = undefined;
			this.resolveFirst();
			// For those that listed the first sessions already.
			this.changed.fire();
			if (dirty) void this.store();
		});
		return this.scanned;
	}

	/** Takes over what the last window read. The scan then checks each file's time against it. */
	private recall(): void {
		if (!this.keep) return;
		let kept: KeptIndex;
		try {
			kept = JSON.parse(fs.readFileSync(this.keep.file, "utf8"));
		} catch {
			return; // The first window, or a file cut short.
		}
		if (kept.version !== this.keep.version || kept.root !== this.root) return;
		for (const { mtimeMs, info } of kept.sessions) this.cache.set(normPath(info.file), { mtimeMs, info });
	}

	private async store(): Promise<void> {
		if (!this.keep) return;
		const { file, version } = this.keep;
		const kept: KeptIndex = { version, root: this.root, sessions: [] };
		// A file without a session may just have been unreadable, so the next window looks again.
		for (const { mtimeMs, info } of this.cache.values()) if (info) kept.sessions.push({ mtimeMs, info });
		// Through a file of its own, so another window never reads it half written.
		const part = `${file}.${process.pid}.tmp`;
		try {
			await fs.promises.mkdir(path.dirname(file), { recursive: true });
			await fs.promises.writeFile(part, JSON.stringify(kept));
			await fs.promises.rename(part, file);
		} catch (err) {
			// Windows refuses the rename while another window reads the file; that one stores its own.
			log.info(`Could not keep the session list for the next window: ${err}`);
			await fs.promises.rm(part, { force: true }).catch(() => undefined);
		}
	}

	/** Resolves once the first scan has read the sessions of `first`; `onDidChange` tells when the rest is there. */
	ready(): Promise<void> {
		void this.ensure();
		return this.firstRead;
	}

	/** Reads every session again, for changes no watcher event told of. */
	async rescan(): Promise<void> {
		this.watcher.revive();
		if (!this.scanned) return this.ensure();
		this.everything = true;
		await this.run(() => this.flush());
	}

	/** Lists session file `file`, which omp reported as running, if no watcher event has yet. */
	note(file: string): void {
		if (this.cache.has(normPath(file)) || !isWithin(file, this.root) || !fs.existsSync(file)) return;
		this.watcher.revive();
		this.onFsEvent(path.relative(this.root, file));
	}

	/** Every session scanned so far, empty ones included, most recently modified first. Await `ready()` or `ensure()` first. */
	list(): SessionInfo[] {
		if (!this.sorted) {
			this.sorted = [];
			for (const { info } of this.cache.values()) if (info) this.sorted.push(info);
			this.sorted.sort((a, b) => b.modified - a.modified);
		}
		return this.sorted;
	}

	/** Metadata for one session file; parses it when it is not indexed (e.g. never listed). */
	find(file: string): SessionInfo | undefined {
		const cached = this.cache.get(normPath(file));
		if (cached) return cached.info ?? undefined;
		try {
			return parseSession(file, fs.statSync(file).mtimeMs) ?? undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * The copies `file`'s conversation went on in: files in its bucket whose `continuationOf`
	 * chain leads back to it, most recently modified first. `--resume <file>` on omp 18.13.2+
	 * opens the newest of them instead of `file`. Uses the listing; await `ensure()` first.
	 */
	continuations(file: string): SessionInfo[] {
		const start = this.find(file);
		if (!start) return [];
		const bucket = normPath(path.dirname(file));
		const byParent = new Map<string, SessionInfo[]>();
		for (const s of this.list()) {
			if (!s.continuationOf || normPath(path.dirname(s.file)) !== bucket) continue;
			const siblings = byParent.get(s.continuationOf);
			if (siblings) siblings.push(s);
			else byParent.set(s.continuationOf, [s]);
		}
		const copies: SessionInfo[] = [];
		const seen = new Set([normPath(file)]);
		const ids = [start.id];
		for (let i = 0; i < ids.length; i++) {
			for (const copy of byParent.get(ids[i]) ?? []) {
				if (seen.has(normPath(copy.file))) continue;
				seen.add(normPath(copy.file));
				copies.push(copy);
				ids.push(copy.id);
			}
		}
		return copies.sort((a, b) => b.modified - a.modified);
	}

	dispose(): void {
		clearTimeout(this.debounce);
		this.watcher.dispose();
		this.changed.dispose();
	}
}
