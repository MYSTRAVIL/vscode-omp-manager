import * as fs from "node:fs";
import * as path from "node:path";
import type * as vscode from "vscode";

// A failed watch is tried again after this long, doubling up to the longest wait. A watch that
// held for longer than that starts over at the first.
const RETRY_MS = 1000;
const RETRY_MAX_MS = 30_000;

export interface WatchOptions {
	recursive?: boolean;
	/** Told when watching fails and when it works again. */
	log?: (message: string) => void;
}

/**
 * Watches a folder and keeps watching it: after an error, after the folder was deleted, or while it
 * does not exist, it tries again. `onEvent` gets the name of each changed file, or null when changes may have been
 * missed and the folder has to be read again: the change buffer overflowed, or the watch started
 * later than the constructor.
 */
export class DirWatcher implements vscode.Disposable {
	private watcher: fs.FSWatcher | undefined;
	private retry: NodeJS.Timeout | undefined;
	private delay = RETRY_MS;
	private startedAt = 0;
	private disposed = false;

	constructor(
		private readonly dir: string,
		private readonly onEvent: (name: string | null) => void,
		private readonly opts: WatchOptions = {},
	) {
		this.start();
	}

	/** Starts now a watch that is waiting for its next try. */
	revive(): void {
		if (this.watcher || this.disposed) return;
		if (this.start()) this.onEvent(null);
	}

	private start(): boolean {
		clearTimeout(this.retry);
		try {
			const watcher = fs.watch(this.dir, { recursive: this.opts.recursive }, (event, name) => {
				if (this.watcher !== watcher) return;
				// A deleted folder ends no watch. On Windows it then sends events under its own full path without
				// a pause, which would keep the extension host busy; elsewhere it stays silent for good.
				if (event === "rename" && ((name && path.isAbsolute(name)) || !fs.existsSync(this.dir))) this.failed(watcher, "it was deleted");
				else this.onEvent(name);
			});
			watcher.on("error", (err) => this.failed(watcher, err));
			this.watcher = watcher;
			this.startedAt = Date.now();
			return true;
		} catch (err) {
			this.again(err);
			return false;
		}
	}

	private failed(watcher: fs.FSWatcher, err: unknown): void {
		if (this.watcher !== watcher) return;
		watcher.close();
		this.watcher = undefined;
		if (Date.now() - this.startedAt > RETRY_MAX_MS) this.delay = RETRY_MS;
		this.again(err);
	}

	private again(err: unknown): void {
		if (this.disposed) return;
		if (this.delay === RETRY_MS) this.opts.log?.(`Cannot watch ${this.dir}; trying again until it works: ${err}`);
		this.retry = setTimeout(() => {
			if (!this.start()) return;
			this.opts.log?.(`Watching ${this.dir} again`);
			this.onEvent(null);
		}, this.delay);
		this.delay = Math.min(this.delay * 2, RETRY_MAX_MS);
	}

	dispose(): void {
		this.disposed = true;
		clearTimeout(this.retry);
		this.watcher?.close();
		this.watcher = undefined;
	}
}
