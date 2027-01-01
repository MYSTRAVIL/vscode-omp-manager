import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import { launcherEnv, mergeEnv, normPath, ompExecutable, terminalMapDir } from "./config";
import { type Renderer, type SessionHost, TerminalHost, wantedRenderer } from "./hosts";
import { type LeaseState, leaseState } from "./lease";
import { log } from "./log";
import { loadPty } from "./pty";
import type { Note } from "./notes";
import type { SessionIndex } from "./sessions";
import { TERN_ENV, TernHost, ternOmpOverlay } from "./tern";
import { DirWatcher } from "./watch";

/** Env var the omp-side hook reads to tie a session to the terminal or Tern tab that runs it. */
export const TERMINAL_ENV = "OMP_VSCODE_TERMINAL";
/** Names the file with the notes that omp adds to the user's next message (src/notes.ts). */
const NOTES_ENV = "OMP_MANAGER_NOTES";

const STATE_KEY = "omp.openSessions";
// Window close can surface as a non-shutdown exit before the extension host stops.
// Removal waits this long so a closing window never forgets its sessions.
const CLOSE_GRACE_MS = 1500;
// Restore waits this long for each session's process before opening the next. A focused editor
// terminal spawns within a few hundred ms and a Tern tab's omp at once; one that does not should not
// hold up the rest.
const SPAWN_WAIT_MS = 2000;
// omp reports its session a second or two after it starts, but an overloaded machine has
// taken over 15 seconds. Silence past this means the hook did not load or omp is stuck.
const REPORT_TIMEOUT_MS = 60_000;
// A killed omp changes no record, so the reported process ids are looked up this often.
const ALIVE_CHECK_MS = 15_000;
// Map files written for omp started by hand in a shell terminal, not by this extension.
const ADOPTED_PREFIX = "pid-";

/** What the omp in a terminal is doing, as reported by the hook. */
export type SessionState = "idle" | "working" | "waiting";
const STATES: readonly string[] = ["idle", "working", "waiting"] satisfies SessionState[];

/** Written by the omp hook to `<agentDir>/vscode-terminals/<key>.json`. */
interface MapRecord {
	terminalId?: string;
	pid?: number;
	ppid?: number;
	/**
	 * On Windows, omp 19.4.2+ runs an interactive omp started from a terminal under a restart
	 * launcher, so `ppid` is that launcher and this is what started it, for example the shell.
	 */
	launcherPpid?: number;
	sessionFile?: string;
	sessionId?: string;
	cwd?: string;
	state?: string;
	updatedAt?: number;
}

interface SavedSession {
	sessionFile: string;
	cwd: string;
	/** Absent in what versions before Tern saved: those sessions ran in terminals. */
	renderer?: Renderer;
	/** The session's `OMP_VSCODE_TERMINAL` and omp process, for a terminal that outlives the extension host. */
	key?: string;
	pid?: number;
	/** Notes on embeds that wait for the user's next message. */
	notes?: readonly Note[];
}

interface Tracked {
	key: string;
	host: SessionHost;
	cwd: string;
	/** What this window launched it with, to open it again elsewhere. */
	opts?: LaunchOptions;
	sessionFile?: string;
	/** The session id and omp process id the hook last reported for this terminal. */
	sessionId?: string;
	pid?: number;
	/** The process the terminal or Tern tab started: omp itself, its launcher or wrapper, or a shell. */
	hostPid?: number;
	state?: SessionState;
	/** The hook has written a record for this terminal. */
	reported: boolean;
	/** omp is gone while its tab is still open or just closing. The session counts as closed until it is resumed. */
	ended?: boolean;
	/** An omp started inside this one, whose reports under this key are ignored. */
	foreignPid?: number;
	/** When the reported omp was first found dead while the process that started it lives on. */
	deadSince?: number;
	/** Launched by this window and not reported within REPORT_TIMEOUT_MS. */
	stalled?: boolean;
	/** When this window launched the terminal; timings in the log are relative to it. */
	launchedAt?: number;
	/** Timestamp when this terminal entered the working state. */
	workingSince?: number;
}

export interface OpenSession {
	host: SessionHost;
	file: string;
	state?: SessionState;
	/** Launched and not yet reported by omp, which can take several seconds to boot. */
	launching: boolean;
}

export interface StateChange {
	sessionFile: string;
	host: SessionHost;
	previous?: SessionState;
	state: SessionState;
	/** How long the session was in the working state, when leaving working. */
	workedMs?: number;
}

export interface SessionClose {
	/** The session's `OMP_VSCODE_TERMINAL` value, or `pid-<pid>` for omp started by hand in a shell. */
	key: string;
	/** No omp session is left in this window. */
	last: boolean;
}

export interface SessionCrash {
	/** The exit code. 0 when omp died behind its Windows restart launcher, which then ends normally. */
	code: number;
	host: SessionHost;
	sessionFile?: string;
	cwd: string;
}

export interface LaunchOptions {
	cwd?: string;
	sessionFile?: string;
	preserveFocus?: boolean;
	/** Overrides the `omp.terminalLocation` setting for a terminal; `panel` always opens a terminal. */
	location?: "editor" | "panel";
	/** Overrides the `omp.renderer` setting. */
	renderer?: Renderer;
	/** omp arguments in place of `omp.extraArgs`, for a launch request. */
	args?: readonly string[];
	/** Environment added over `omp.env`. */
	env?: Readonly<Record<string, string>>;
	/** Another tab opens over this one at once, so a Tern tab does not load Tern yet. */
	covered?: boolean;
	/** Notes on embeds that waited in the session when its window closed. */
	notes?: readonly Note[];
}

function fileExists(file: string): boolean {
	try {
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// EPERM: the process exists but belongs to someone else.
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Deletes a map record if Windows lets it. A delete fails with EPERM while the file is
 * delete-pending: windows that start together all delete the same dead record, and one
 * window's open read handle keeps another window's delete pending.
 */
function removeRecord(file: string): void {
	try {
		fs.rmSync(file, { force: true });
	} catch {
		// Another window is deleting it or a process holds it open; the next activation retries.
	}
}

function envKey(terminal: vscode.Terminal): string | undefined {
	const opts = terminal.creationOptions;
	const value = "env" in opts ? opts.env?.[TERMINAL_ENV] : undefined;
	return typeof value === "string" && value ? value : undefined;
}

/**
 * Tracks omp sessions, in terminals and in Tern tabs, in open order and persists them per
 * workspace, so the sessions open when VS Code closed come back in the same order on next start.
 */
export class SessionTracker implements vscode.Disposable {
	private tracked: Tracked[] = [];
	private readonly pids = new Map<vscode.Terminal, number>();
	private readonly pendingClose = new Map<Tracked, NodeJS.Timeout>();
	private readonly reportTimers = new Set<NodeJS.Timeout>();
	private disposed = false;
	private warnedPty = false;
	private readonly disposables: vscode.Disposable[] = [];
	private watcher: DirWatcher | undefined;
	readonly log = log;
	private restoring = false;
	private warnedUnreported = false;
	/** A terminal this window launched with the hook has reported, so this omp loads it. */
	private hookLoaded = false;
	/**
	 * Saved sessions awaiting an answer to the "ask" restore prompt. save() keeps them in
	 * the saved list, so neither a pending nor a dismissed prompt forgets them.
	 */
	private pendingRestore: SavedSession[] = [];
	/** Session files (normalized) whose lease check is in flight, so a double click launches once. */
	private readonly checking = new Set<string>();
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;
	private readonly stateChanged = new vscode.EventEmitter<StateChange>();
	readonly onDidChangeState = this.stateChanged.event;
	private readonly closed = new vscode.EventEmitter<SessionClose>();
	/** Fires for each omp session untracked after it closed. A VS Code shutdown does not fire it. */
	readonly onDidCloseSession = this.closed.event;
	private readonly crashed = new vscode.EventEmitter<SessionCrash>();
	/** Fires when an omp this extension launched crashes, is killed or exits with an error. */
	readonly onDidCrash = this.crashed.event;
	private aliveTimer: NodeJS.Timeout | undefined;

	/**
	 * `hookPath`: the bundled omp extension that reports each terminal's session. `index`
	 * links a session to the copies its conversation went on in. `lease` asks whether
	 * another omp process holds any of the given session ids.
	 */
	constructor(
		private readonly ctx: vscode.ExtensionContext,
		private readonly hookPath: string,
		private readonly index: SessionIndex,
		private readonly lease: (ids: readonly string[]) => Promise<LeaseState> = leaseState,
	) {}

	async start(): Promise<void> {
		// Before anything waits: the user can open a session meanwhile, whose save() would drop these.
		const stored = this.ctx.workspaceState.get<SavedSession[]>(STATE_KEY) ?? [];
		this.restoring = true;
		const dir = terminalMapDir();
		fs.mkdirSync(dir, { recursive: true });
		this.disposables.push(
			vscode.window.onDidOpenTerminal((t) => void this.notePid(t)),
			vscode.window.onDidCloseTerminal((t) => this.onTerminalClose(t)),
			vscode.window.onDidChangeWindowState((s) => {
				if (s.focused) this.checkAlive();
			}),
		);
		this.aliveTimer = setInterval(() => this.checkAlive(), ALIVE_CHECK_MS);
		this.watcher = new DirWatcher(dir, (name) => this.onMapDirEvent(dir, name), { log: (m) => this.log.warn(m) });

		// Terminals survive an extension host restart; re-adopt ours before restoring. A Tern
		// session's omp ran in the old extension host, so it is gone and restores like the rest.
		await Promise.all(vscode.window.terminals.map((t) => this.notePid(t)));
		for (const terminal of vscode.window.terminals) {
			const key = envKey(terminal);
			if (!key) continue;
			// What it ran before, in case its record is lost or an omp started inside it overwrote it.
			const before = stored.find((s) => s.key === key);
			const entry = this.track(new TerminalHost(terminal), key, before?.cwd ?? "", before?.sessionFile);
			entry.pid = before?.pid;
			entry.reported = before !== undefined;
		}
		this.applyMapDir(dir);

		const saved = await this.locate(stored);
		const open = this.openSessions();
		const toRestore = saved.filter((s) => !open.has(normPath(s.sessionFile)));
		const mode = vscode.workspace.getConfiguration("omp").get<string>("restoreOnStartup", "always");
		if (mode === "always") await this.restore(toRestore);
		else if (mode === "ask" && toRestore.length) this.askRestore(toRestore);
		this.restoring = false;
		this.save();
		this.changed.fire();
	}

	/**
	 * The saved sessions whose files still exist. A file that is gone is looked up in the index by
	 * its name: `/move` and `omp mv` (omp 19.5+) move a session to another project's bucket under
	 * the same `<time>_<id>.jsonl` name and rewrite its cwd. A move while VS Code was closed leaves
	 * the old path saved, and so did a live move before omp-session-core followed it.
	 */
	private async locate(saved: readonly SavedSession[]): Promise<SavedSession[]> {
		const found: SavedSession[] = [];
		for (const s of saved) {
			if (fileExists(s.sessionFile)) {
				found.push(s);
				continue;
			}
			await this.index.ensure();
			const name = path.basename(normPath(s.sessionFile));
			const moved = this.index.list().find((info) => path.basename(normPath(info.file)) === name);
			if (!moved) continue;
			this.log.info(`${s.sessionFile} is gone; restoring ${moved.file}, which has its name`);
			found.push({ ...s, sessionFile: moved.file, cwd: moved.cwd });
		}
		return found;
	}

	/** Session file (normalized) -> host and state, for every open omp session. */
	openSessions(): Map<string, OpenSession> {
		const out = new Map<string, OpenSession>();
		for (const t of this.tracked) {
			if (t.sessionFile && !t.ended) out.set(normPath(t.sessionFile), { host: t.host, file: t.sessionFile, state: t.state, launching: !t.reported && !t.stalled });
		}
		return out;
	}

	/** The open omp session that runs session `sessionId` or the omp process `pid`, as the hook reported them. */
	hostOf(sessionId: string, pid: number): SessionHost | undefined {
		return this.tracked.find((t) => t.sessionId === sessionId || t.pid === pid)?.host;
	}

	/**
	 * Focuses the session already running `sessionFile`, or resumes it in a new one, asking first
	 * when another omp process holds it. With `location`, an open terminal also moves there; a
	 * Tern tab stays in the editor area.
	 */
	async open(opts: LaunchOptions): Promise<void> {
		const existing = opts.sessionFile ? this.running(opts.sessionFile) : undefined;
		if (!existing) {
			if (opts.sessionFile && !(await this.confirmResume(opts.sessionFile))) return;
			// The new tab replaces the one a dead omp left.
			const file = opts.sessionFile && normPath(opts.sessionFile);
			const dead = this.tracked.filter((t) => t.ended && t.sessionFile && normPath(t.sessionFile) === file);
			this.launch(opts);
			for (const t of dead) {
				this.untrack(t);
				t.host.dispose();
			}
			return;
		}
		existing.host.show(opts.preserveFocus);
		if (!(existing.host instanceof TerminalHost)) return;
		// Both commands act on the active terminal, which show() just set.
		if (opts.location === "panel") await vscode.commands.executeCommand("workbench.action.terminal.moveToTerminalPanel");
		else if (opts.location === "editor") await vscode.commands.executeCommand("workbench.action.terminal.moveToEditor");
	}

	/**
	 * Whether to resume `sessionFile`. omp forks a session another omp process holds into a new
	 * file, so that takes the user's consent. The check covers the copies its conversation went on
	 * in, since `--resume` opens the newest. A failed check resumes without asking: at worst omp
	 * forks, which loses nothing.
	 */
	private async confirmResume(sessionFile: string): Promise<boolean> {
		const info = this.index.find(sessionFile);
		if (!info) return true;
		const key = normPath(sessionFile);
		if (this.checking.has(key)) return false;
		this.checking.add(key);
		try {
			const ids = [info.id, ...this.index.continuations(sessionFile).map((c) => c.id)];
			if ((await this.lease(ids)) !== "held") return true;
			const fork = "Open a fork";
			const answer = await vscode.window.showWarningMessage(
				"This session is open in another omp process.",
				{ modal: true, detail: "Opening it here makes omp fork the conversation into a new session file." },
				fork,
			);
			return answer === fork;
		} finally {
			this.checking.delete(key);
		}
	}

	/**
	 * The terminal running `sessionFile` or a copy its conversation went on in. omp 18.13.2+
	 * resumes the newest such copy instead of the file given, so launching another omp for an
	 * old copy whose continuation runs here would start a second process on that conversation.
	 */
	private running(sessionFile: string): OpenSession | undefined {
		const open = this.openSessions();
		const direct = open.get(normPath(sessionFile));
		if (direct) return direct;
		for (const copy of this.index.continuations(sessionFile)) {
			const found = open.get(normPath(copy.file));
			if (found) return found;
		}
		return undefined;
	}

	/** The renderer for `opts`. Tern needs VS Code's node-pty; without it the session opens in a terminal. */
	private rendererFor(opts: LaunchOptions): Renderer {
		if (wantedRenderer(opts) === "terminal") return "terminal";
		const { pty, error } = loadPty();
		if (pty) return "tern";
		this.log.error(`Tern sessions need VS Code's node-pty, which did not load (${error}); opening a terminal instead`);
		if (!this.warnedPty) {
			this.warnedPty = true;
			void vscode.window
				.showWarningMessage("Tern sessions need VS Code's built-in node-pty, which this VS Code could not load, so omp opens in a VS Code terminal.", "Show Log")
				.then((choice) => {
					if (choice) this.log.show();
				});
		}
		return "terminal";
	}

	/** `continueTurn`: open with `--restore`, which also goes on with a turn and subagents the last omp left unfinished. */
	launch(opts: LaunchOptions, continueTurn = false): SessionHost {
		const launchedAt = Date.now();
		const cfg = vscode.workspace.getConfiguration("omp");
		const key = crypto.randomUUID();
		const renderer = this.rendererFor(opts);
		const location = opts.location ?? cfg.get<string>("terminalLocation");
		const inPanel = renderer === "terminal" && location === "panel";

		// Apply extraArgs after the hook, before --resume or --restore. A launch request brings
		// its own arguments instead: a --model in extraArgs would override the one it asked for.
		const args = ["-e", this.hookPath];
		const extraArgs = opts.args ?? cfg.get<unknown[]>("extraArgs", []);
		for (const a of extraArgs) if (typeof a === "string") args.push(a);
		const reopen = continueTurn ? "--restore" : "--resume";
		if (opts.sessionFile) args.push(reopen, opts.sessionFile);

		// Merge custom env, then the request's env, but let OMP_VSCODE_TERMINAL always win
		const env: Record<string, string> = { [TERMINAL_ENV]: key };
		const customEnv = cfg.get<Record<string, unknown>>("env", {});
		for (const [k, v] of [...Object.entries(customEnv), ...Object.entries(opts.env ?? {})]) {
			if (typeof v === "string" && k !== TERMINAL_ENV) env[k] = v;
		}

		const host = renderer === "tern" ? this.openTern(opts, key, args, env) : this.openTerminal(opts, args, env, inPanel);
		const entry = this.track(host, key, opts.cwd ?? "", opts.sessionFile);
		entry.opts = opts;
		entry.launchedAt = launchedAt;
		if (host instanceof TernHost) {
			host.onDidChangeNotes(() => this.save());
			const closing = host.onDidClose(() => this.scheduleUntrack(entry));
			const reopening = host.onDidRequestTerminal(() => {
				// The session moves to a terminal: its tab closing is no session ending.
				closing.dispose();
				reopening.dispose();
				void this.reopenInTerminal(entry, host);
			});
			// Shown like an omp that never reported: open, with no status.
			host.onDidFail(() => {
				entry.stalled = true;
				this.changed.fire();
			});
			host.onDidExit((code) => {
				const crashed = code !== 0 || this.leftRecord(entry);
				this.end(entry);
				if (crashed) this.crashed.fire({ code, host, sessionFile: entry.sessionFile, cwd: entry.cwd });
			});
		}
		const what = opts.sessionFile ? `${reopen.slice(2)} ${opts.sessionFile}` : opts.args ? "launch request" : "new session";
		const where = renderer === "tern" ? "Tern tab" : inPanel ? "panel" : "editor";
		this.log.info(`[${key.slice(0, 8)}] ${what} in ${where}; ${renderer === "tern" ? "tab" : "terminal"} created ${this.since(entry)}`);
		void host.processId.then((pid) => {
			entry.hostPid = pid;
			this.log.info(`[${key.slice(0, 8)}] process ${pid ?? "(none)"} started ${this.since(entry)}`);
		});
		this.watchForReport(entry);
		this.save();
		this.changed.fire();
		return host;
	}

	private openTerminal(opts: LaunchOptions, args: string[], env: Record<string, string>, inPanel: boolean): TerminalHost {
		const cfg = vscode.workspace.getConfiguration("omp");
		const iconId = cfg.get<string>("terminalIcon")?.trim() || "sparkle";
		const colorId = cfg.get<string>("terminalColor")?.trim();
		const color = colorId ? new vscode.ThemeColor(colorId) : undefined;

		const terminal = vscode.window.createTerminal({
			// No `name`: a fixed name would pin the tab label. Without one, the tab follows
			// the title omp sets (`π > <session title>`) when `terminal.integrated.tabs.title`
			// includes `${sequence}`.
			shellPath: ompExecutable(),
			shellArgs: args,
			cwd: opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : undefined,
			env,
			iconPath: new vscode.ThemeIcon(iconId, color),
			color,
			// VS Code must not revive these itself; this tracker restores them.
			isTransient: true,
			location: inPanel
				? vscode.TerminalLocation.Panel
				: { viewColumn: vscode.ViewColumn.Active, preserveFocus: opts.preserveFocus },
		});
		if (inPanel) terminal.show(opts.preserveFocus);
		return new TerminalHost(terminal);
	}

	/** omp on this extension's own pseudoterminal, drawn by Tern in an editor tab. */
	private openTern(opts: LaunchOptions, key: string, args: string[], env: Record<string, string>): TernHost {
		// The environment VS Code gives a terminal's process: the extension host's, cleaned of its own variables.
		const notesFile = path.join(os.tmpdir(), "omp-manager-notes", `${key}.json`);
		const full = mergeEnv(launcherEnv(process.env), TERN_ENV, env, { [NOTES_ENV]: notesFile });
		const pty = loadPty().pty;
		if (!pty) throw new Error("node-pty is not loaded");
		const title = opts.sessionFile ? this.index.find(opts.sessionFile)?.title : undefined;
		// Last, so it wins over a --config in omp.extraArgs or a launch request's arguments.
		const ternArgs = [...args];
		try {
			ternArgs.push("--config", ternOmpOverlay(this.ctx.globalStorageUri.fsPath));
		} catch (err) {
			this.log.warn(`[${key.slice(0, 8)}] could not write the omp settings for Tern sessions, so the mouse wheel may not scroll: ${err}`);
		}
		return new TernHost(this.ctx, pty, { file: ompExecutable(), args: ternArgs, cwd: opts.cwd, env: full, preserveFocus: opts.preserveFocus, label: key.slice(0, 8), title, covered: opts.covered, notesFile, notes: opts.notes }, this.log);
	}

	/**
	 * Tern could not draw a session: open it in a VS Code terminal. Its omp, if it runs, ends
	 * first, since a second omp on the same session would fork it.
	 */
	private async reopenInTerminal(entry: Tracked, host: TernHost): Promise<void> {
		await host.close();
		if (this.disposed) return;
		if (this.tracked.includes(entry)) this.untrack(entry);
		this.log.info(`[${entry.key.slice(0, 8)}] reopening in a VS Code terminal`);
		// omp writes the file with the first prompt; without one there is nothing to resume, and omp would refuse to.
		const sessionFile = entry.sessionFile && fileExists(entry.sessionFile) ? entry.sessionFile : undefined;
		this.launch({ ...entry.opts, cwd: entry.cwd || entry.opts?.cwd, sessionFile, renderer: "terminal", preserveFocus: false });
	}

	private since(entry: Tracked): string {
		return entry.launchedAt === undefined ? "" : `+${Date.now() - entry.launchedAt}ms`;
	}

	// Launches one at a time: VS Code defers spawning a terminal until its editor is
	// laid out, and a burst of hidden editor terminals at startup can come up blank.
	// Each restored tab takes focus in turn so it spawns before the next opens. A Tern tab the next
	// one hides loads Tern only when the user looks at it.
	private async restore(sessions: SavedSession[]): Promise<void> {
		this.restoring = true;
		// Sessions come back here after VS Code closed or crashed, which can cut a turn off mid-run.
		const continueTurns = vscode.workspace.getConfiguration("omp").get<boolean>("restoreContinuesTurns", false);
		try {
			for (const [n, s] of sessions.entries()) {
				// A session may have been opened by hand while the "ask" prompt waited.
				if (this.openSessions().has(normPath(s.sessionFile))) continue;
				const host = this.launch({ cwd: s.cwd, sessionFile: s.sessionFile, renderer: s.renderer ?? "terminal", covered: n < sessions.length - 1, notes: s.notes }, continueTurns);
				const settled = await Promise.race([host.processId.then(() => true), sleep(SPAWN_WAIT_MS).then(() => false)]);
				if (!settled) this.log.warn(`No process ${SPAWN_WAIT_MS}ms after restoring ${s.sessionFile}; restoring the next session`);
			}
		} finally {
			this.restoring = false;
		}
	}

	/** Asks without blocking activation. Unanswered sessions stay saved for the next start. */
	private askRestore(sessions: SavedSession[]): void {
		this.pendingRestore = sessions;
		const n = sessions.length;
		const msg = n === 1 ? "Restore 1 omp session?" : `Restore ${n} omp sessions?`;
		void vscode.window.showInformationMessage(msg, "Restore").then(async (choice) => {
			if (choice !== "Restore") return;
			this.pendingRestore = [];
			await this.restore(sessions);
			this.save();
			this.changed.fire();
		});
	}

	/** Warns once per window when a launched omp never reports its session. */
	private watchForReport(entry: Tracked): void {
		const timer = setTimeout(() => {
			this.reportTimers.delete(timer);
			const alive = this.tracked.includes(entry) && !this.pendingClose.has(entry);
			// The tab itself says why omp could not start.
			const failed = entry.host instanceof TernHost && !entry.host.started;
			if (!alive || entry.reported || failed) return;
			const id = entry.key.slice(0, 8);
			// The record can be on disk with its watcher event lost.
			this.applyMapFile(path.join(terminalMapDir(), `${entry.key}.json`));
			if (entry.reported) {
				this.log.warn(`[${id}] found the record of omp without its watcher event`);
				return;
			}
			entry.stalled = true;
			this.changed.fire();
			if (this.hookLoaded) {
				this.log.warn(`[${id}] omp has not reported ${this.since(entry)}; other terminals load the hook, so this omp is slow or stuck`);
				return;
			}
			this.log.warn(`[${id}] omp has not reported ${this.since(entry)}; check that it can load ${this.hookPath} with -e`);
			if (this.warnedUnreported) return;
			this.warnedUnreported = true;
			void vscode.window
				.showWarningMessage(
					"omp has not reported its session within a minute, so it shows no status and a session started in it will not be restored. " +
						`Check that this omp version can load extensions with -e (${this.hookPath}).`,
					"Show Log",
				)
				.then((choice) => {
					if (choice) this.log.show();
				});
		}, REPORT_TIMEOUT_MS);
		this.reportTimers.add(timer);
	}

	private track(host: SessionHost, key: string, cwd: string, sessionFile?: string): Tracked {
		// A terminal gets a new host object each time it is looked at; match by the terminal.
		const existing = this.tracked.find((t) => (host instanceof TerminalHost && t.host instanceof TerminalHost ? t.host.terminal === host.terminal : t.host === host));
		if (existing) return existing;
		const entry: Tracked = { key, host, cwd, sessionFile, reported: false };
		this.tracked.push(entry);
		return entry;
	}

	private async notePid(terminal: vscode.Terminal): Promise<void> {
		const pid = await terminal.processId;
		if (pid !== undefined) this.pids.set(terminal, pid);
	}

	/**
	 * `name` is null when events were lost, so every record is read again: the watcher failed for a
	 * while, or its buffer overflowed. On Windows a burst of writes while the extension host is busy
	 * does that.
	 */
	private onMapDirEvent(dir: string, name: string | null): void {
		if (name === null) this.applyMapDir(dir);
		else if (name.endsWith(".json")) this.applyMapFile(path.join(dir, name));
	}

	private applyMapDir(dir: string): void {
		let names: string[];
		try {
			names = fs.readdirSync(dir);
		} catch {
			// The folder is gone; the watcher waits for it to come back.
			return;
		}
		for (const name of names) if (name.endsWith(".json")) this.applyMapFile(path.join(dir, name));
	}

	private applyMapFile(file: string): void {
		const key = path.basename(file, ".json");
		let rec: MapRecord;
		try {
			rec = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch (err) {
			// A deleted pid map means omp exited cleanly in a shell that stays open.
			const gone = (err as NodeJS.ErrnoException).code === "ENOENT";
			const adopted = this.tracked.find((t) => t.key === key && key.startsWith(ADOPTED_PREFIX));
			if (gone && adopted) this.untrack(adopted);
			return;
		}
		if (typeof rec.pid === "number" && !pidAlive(rec.pid)) {
			// omp is gone (VS Code closed or it crashed); the saved workspace state already has the session.
			removeRecord(file);
			return;
		}
		if (typeof rec.sessionFile !== "string") return;

		let entry = this.tracked.find((t) => t.key === key);
		if (!entry && key.startsWith(ADOPTED_PREFIX)) {
			// The shell's pid is omp's parent, or the launcher's parent under omp's Windows restart launcher.
			const terminal = vscode.window.terminals.find((t) => {
				const pid = this.pids.get(t);
				return pid !== undefined && (pid === rec.ppid || pid === rec.pid || pid === rec.launcherPpid);
			});
			const holder = terminal && this.tracked.find((t) => t.host instanceof TerminalHost && t.host.terminal === terminal);
			// A terminal that runs an omp already: this one was started by it, or beside it.
			if (holder && (!holder.key.startsWith(ADOPTED_PREFIX) || (holder.pid !== undefined && pidAlive(holder.pid)))) return;
			if (holder) this.untrack(holder);
			if (terminal) entry = this.track(new TerminalHost(terminal), key, "");
		}
		if (!entry) return;
		if (!this.belongs(entry, rec)) {
			if (entry.foreignPid !== rec.pid) this.log.info(`[${key.slice(0, 8)}] ignoring the reports of omp ${rec.pid}: it was started inside this session and inherited its key`);
			entry.foreignPid = rec.pid;
			return;
		}
		if (!entry.reported && entry.launchedAt !== undefined) this.log.info(`[${key.slice(0, 8)}] omp reported (${rec.state ?? "idle"}) ${this.since(entry)}`);
		entry.reported = true;
		entry.stalled = false;
		entry.ended = false;
		entry.deadSince = undefined;
		if (!key.startsWith(ADOPTED_PREFIX)) this.hookLoaded = true;
		entry.sessionId = typeof rec.sessionId === "string" && rec.sessionId ? rec.sessionId : undefined;
		const pid = typeof rec.pid === "number" ? rec.pid : undefined;
		const replaced = entry.pid !== pid;
		entry.pid = pid;
		const cwd = typeof rec.cwd === "string" ? rec.cwd : entry.cwd;
		// Hooks older than state reporting write no state; treat those sessions as idle.
		const state = (rec.state && STATES.includes(rec.state) ? rec.state : "idle") as SessionState;
		const previous = entry.state;
		const moved = entry.sessionFile !== rec.sessionFile || entry.cwd !== cwd;
		if (replaced && !moved) this.save();
		if (!moved && previous === state) return;
		entry.sessionFile = rec.sessionFile;
		entry.cwd = cwd;

		// Track working time
		let workedMs: number | undefined;
		if (state === "working" && previous !== "working") {
			entry.workingSince = Date.now();
		} else if (state !== "working" && previous === "working" && entry.workingSince) {
			workedMs = Date.now() - entry.workingSince;
			entry.workingSince = undefined;
		}

		entry.state = state;
		if (moved) this.save();
		this.changed.fire();
		if (previous !== state) {
			const change: StateChange = { sessionFile: rec.sessionFile, host: entry.host, previous, state };
			if (workedMs !== undefined) change.workedMs = workedMs;
			this.stateChanged.fire(change);
		}
	}

	/**
	 * Whether `rec`, found under `entry`'s key, is about the omp of that terminal. An omp started from
	 * inside a session inherits its `OMP_VSCODE_TERMINAL` and reports under the same key.
	 */
	private belongs(entry: Tracked, rec: MapRecord): boolean {
		const host = this.hostPidOf(entry);
		if (rec.pid === undefined || rec.pid === entry.pid || rec.pid === host) return true;
		// The terminal's own omp lives. A restarted one reports only after the old one is gone.
		if (entry.pid !== undefined && pidAlive(entry.pid)) return false;
		if (host === undefined) return true;
		// A tab whose own process ended runs nothing; what still reports outlived it.
		if (entry.ended && !pidAlive(host)) return false;
		// omp's parent, or the parent of its Windows restart launcher. A wrapper script around omp can add
		// more processes between; then this window knows its own launch, since the first report after it is omp's.
		return rec.ppid === host || rec.launcherPpid === host || entry.launchedAt !== undefined;
	}

	/**
	 * `entry`'s omp is gone and its record is still there: the hook deletes it when omp exits as asked.
	 * Hooks before 0.12.0 also left it when omp quit before the first prompt, with no session file yet.
	 */
	private leftRecord(entry: Tracked): boolean {
		if (entry.pid === undefined || pidAlive(entry.pid) || !entry.sessionFile || !fileExists(entry.sessionFile)) return false;
		try {
			return JSON.parse(fs.readFileSync(path.join(terminalMapDir(), `${entry.key}.json`), "utf8")).pid === entry.pid;
		} catch {
			return false;
		}
	}

	private hostPidOf(entry: Tracked): number | undefined {
		if (entry.hostPid !== undefined) return entry.hostPid;
		return entry.host instanceof TerminalHost ? this.pids.get(entry.host.terminal) : undefined;
	}

	/** Notices omps that died without a word: killed, crashed, or gone with their launcher. */
	private checkAlive(): void {
		for (const entry of [...this.tracked]) {
			if (entry.pid === undefined || entry.ended || this.pendingClose.has(entry) || pidAlive(entry.pid)) continue;
			// It may have restarted, with the event for its new record lost.
			this.applyMapFile(path.join(terminalMapDir(), `${entry.key}.json`));
			if (!this.tracked.includes(entry) || pidAlive(entry.pid)) continue;
			const id = entry.key.slice(0, 8);
			if (entry.key.startsWith(ADOPTED_PREFIX)) {
				this.log.info(`[${id}] omp ${entry.pid} is gone; its shell stays open`);
				this.untrack(entry);
				continue;
			}
			// omp's launcher starts a new omp for `/restart`, which takes seconds to report.
			const host = this.hostPidOf(entry);
			if (host !== undefined && pidAlive(host)) {
				entry.deadSince ??= Date.now();
				if (Date.now() - entry.deadSince < REPORT_TIMEOUT_MS) {
					if (!entry.reported) continue;
					entry.reported = false;
					entry.state = entry.workingSince = undefined;
					this.changed.fire();
					continue;
				}
			}
			this.log.info(`[${id}] omp ${entry.pid} is gone; its tab stays open`);
			this.end(entry);
		}
	}

	/** omp is gone and its tab stays: the session counts as closed, and resuming it replaces the tab. */
	private end(entry: Tracked): void {
		entry.ended = true;
		entry.state = entry.workingSince = entry.pid = undefined;
		removeRecord(path.join(terminalMapDir(), `${entry.key}.json`));
		this.save();
		this.changed.fire();
	}

	private onTerminalClose(terminal: vscode.Terminal): void {
		this.pids.delete(terminal);
		const entry = this.tracked.find((t) => t.host instanceof TerminalHost && t.host.terminal === terminal);
		if (!entry || terminal.exitStatus?.reason === vscode.TerminalExitReason.Shutdown) return;
		this.scheduleUntrack(entry);
		// VS Code closes the tab whatever the exit code. A terminal the user closes has no code: its process
		// still ran. The reason does not tell them apart: an editor tab whose process ended counts as
		// closed by the user (VS Code 1.151). In an adopted shell the code is the shell's.
		const code = terminal.exitStatus?.code;
		this.log.info(`[${entry.key.slice(0, 8)}] terminal closed, ${code === undefined ? "omp still running" : `exit code ${code}`}`);
		if (code === undefined || entry.key.startsWith(ADOPTED_PREFIX)) return;
		if (!code && !this.leftRecord(entry)) return;
		this.log.warn(`[${entry.key.slice(0, 8)}] omp ${code ? `exited with code ${code}` : "died"}`);
		// Closed from now on, so the notice's Resume need not wait for the grace period.
		entry.ended = true;
		this.changed.fire();
		this.crashed.fire({ code, host: entry.host, sessionFile: entry.sessionFile, cwd: entry.cwd });
	}

	private scheduleUntrack(entry: Tracked): void {
		if (this.disposed || this.pendingClose.has(entry) || !this.tracked.includes(entry)) return;
		this.pendingClose.set(
			entry,
			setTimeout(() => {
				this.pendingClose.delete(entry);
				this.untrack(entry);
				this.closed.fire({ key: entry.key, last: !this.tracked.length });
			}, CLOSE_GRACE_MS),
		);
	}

	private untrack(entry: Tracked): void {
		this.tracked = this.tracked.filter((t) => t !== entry);
		removeRecord(path.join(terminalMapDir(), `${entry.key}.json`));
		this.save();
		this.changed.fire();
	}

	private save(): void {
		if (this.restoring) return;
		const list: SavedSession[] = [];
		for (const t of this.tracked) {
			if (!t.sessionFile) continue;
			const notes = t.host instanceof TernHost ? t.host.notes : [];
			list.push({ sessionFile: t.sessionFile, cwd: t.cwd, renderer: t.host.renderer, key: t.key, ...(t.pid === undefined ? {} : { pid: t.pid }), ...(notes.length ? { notes } : {}) });
		}
		// Sessions still awaiting the restore prompt go after the open ones.
		const saved = new Set(list.map((s) => normPath(s.sessionFile)));
		for (const s of this.pendingRestore) if (!saved.has(normPath(s.sessionFile))) list.push(s);
		void this.ctx.workspaceState.update(STATE_KEY, list);
	}

	dispose(): void {
		// Pending removals are dropped on purpose: disposal means the window is going away.
		this.disposed = true;
		clearInterval(this.aliveTimer);
		for (const timer of this.pendingClose.values()) clearTimeout(timer);
		this.pendingClose.clear();
		for (const timer of this.reportTimers) clearTimeout(timer);
		this.reportTimers.clear();
		this.watcher?.dispose();
		for (const d of this.disposables) d.dispose();
		// A Tern session's omp runs in this extension host and ends with it; close its tab too.
		for (const t of this.tracked) if (t.host instanceof TernHost) t.host.dispose();
		this.changed.dispose();
		this.stateChanged.dispose();
		this.closed.dispose();
		this.crashed.dispose();
		this.log.dispose();
	}
}