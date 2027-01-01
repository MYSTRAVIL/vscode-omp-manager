import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { EmbedNames, type EmbedTheme, EmbedServer, inPieces, MarkdownPictures, WholeMessages } from "./embeds";
import type { SessionHost } from "./hosts";
import { type Note, PendingNotes } from "./notes";
import type { Pty, PtyOptions } from "./pty";
import { restartGpuProcess } from "./gpuProcess";
import { assetStamp, checkAsset, ensureTernAssets, removeOldVersions, TERN_ASSETS, TERN_HELLO, TERN_VERSION } from "./ternAssets";
import { parseChords } from "./ternKeys";
import { TerminalModes } from "./ternModes";

// A Tern session: omp runs on a pseudoterminal this extension owns, and a webview panel draws it
// with Tern's renderer (WebAssembly and WebGPU). omp sees `TERM_PROGRAM=tern` and answers with its
// native interface over the Tern Surface Protocol. Bytes go both ways through postMessage.

export const TERN_VIEW_TYPE = "omp.tern";
// Batches pty output for this long before posting it, so a burst is one message.
const OUTPUT_BATCH_MS = 4;
// How long close() waits for omp to exit after its pseudoterminal closed.
const EXIT_WAIT_MS = 5000;
// omp starts with the tab, beside the page, which takes from one second to over a minute to draw. It starts at
// the size the last tab had, or at this one, and gets the tab's own once Tern has measured it.
const FIRST_SIZE = { cols: 120, rows: 40 };
/** `globalState`: the size of the tab that drew last. */
const SIZE_KEY = "tern.size";
/** `globalState`: the `assetStamp` of the files that matched their hashes. */
const CHECKED_KEY = "tern.checked";
// A page is ready about 50 ms after its tab opened, and a restore opens the next tab only a little later.
const COVER_WAIT_MS = 500;
// Output kept for a page that has not drawn yet. omp's native interface stops by itself after a few frames
// nobody acknowledged; its plain text interface does not.
const UNSEEN_OUTPUT_MAX = 4 * 1024 * 1024;

/** Environment that makes omp draw for Tern, added over the session's own. The last one has the hook tell the agent what an `<iframe>` can show here. */
export const TERN_ENV: Readonly<Record<string, string>> = { TERM_PROGRAM: "tern", TERM_PROGRAM_VERSION: TERN_VERSION, COLORTERM: "truecolor", OMP_MANAGER_EMBEDS: "1" };

// omp settings for Tern sessions only, passed as a `--config` overlay after the user's arguments.
// With `tui.mouse` on, omp keeps mouse tracking for its native interface too. Tern 1.0 scrolls that
// interface with the wheel all the same (0.9 did not), but still sends clicks beside it to omp as mouse
// reports, and by its source the wheel too while the interface is not up. omp ignores these reports.
// A Tern session needs no mouse tracking: clicks on omp's interface reach it as Tern events, links
// through onOpenUrl. omp still reads the user's own config for everything else.
const OMP_OVERLAY = "# Written by omp-manager for its Tern sessions. Edits are overwritten.\ntui:\n  mouse: false\n";

/**
 * The path of the omp config overlay for Tern sessions in `storage`, written when missing or out
 * of date. Throws when it cannot be written: omp fails to start with a `--config` file it cannot read.
 */
export function ternOmpOverlay(storage: string): string {
	const file = path.join(storage, "omp-tern.yml");
	try {
		if (fs.readFileSync(file, "utf8") === OMP_OVERLAY) return file;
	} catch {
		// Not written yet.
	}
	fs.mkdirSync(storage, { recursive: true });
	// Through a file of its own, so an omp starting in another window never reads it half written.
	const part = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(part, OMP_OVERLAY);
	try {
		fs.renameSync(part, file);
	} catch (err) {
		fs.rmSync(part, { force: true });
		// Windows refuses the rename while an omp reads the file another window just wrote.
		if (fs.readFileSync(file, "utf8") !== OMP_OVERLAY) throw err;
	}
	return file;
}

/**
 * The window titles (OSC 0 and 2) in `text`, and the tail to prepend to the next chunk when a
 * title sequence is cut off at the end.
 */
export function parseTitles(text: string): { titles: string[]; rest: string } {
	const titles: string[] = [];
	const re = /\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
	for (let m = re.exec(text); m; m = re.exec(text)) titles.push(m[1]);
	const open = text.lastIndexOf("\x1b]");
	const rest = open >= 0 && !/\x07|\x1b\\/.test(text.slice(open)) && text.length - open < 1024 ? text.slice(open) : "";
	return { titles, rest };
}

// omp asks which kitty keyboard flags are set (`CSI ? u`) to learn whether the terminal knows that
// protocol. An embedded Tern knows it but drops its answer to such queries, so omp stayed with the old
// encoding, where Shift+Enter and Ctrl+J are plain Enter. This answers for Tern: known, no flags set.
const KEYBOARD_QUERY = "\x1b[?u";
const KEYBOARD_REPLY = "\x1b[?0u";

// Tern reports focus to omp (DECSET 1004) only while it draws a frame, and a tab that another tab hides
// draws none. That tab's omp would go on as focused, and what it finishes there would count as seen. So
// the page tells the host its focus, and the host reports it as well; a repeated report changes nothing.
const FOCUS_MODE = 1004;
const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";

// What Tern tells omp when a message did not arrive whole: omp then describes its whole interface again. A
// newly loaded Tern has none of it, and an idle omp would send nothing, so the tab would stay empty until a
// key. A new window size does not help: omp's native interface takes its size from Tern's own events.
const LOST_MESSAGE = '\x1b_tsp;e;{"ev":"error","msg":"the page was loaded again"}\x1b\\';

// ConPTY starts by asking the terminal what it is (`CSI c`) and holds omp's first output back for 3 s
// when nothing answers; an embedded Tern drops this answer too. The reply is the one VS Code's own
// terminal gives. omp's later `CSI c` stay unanswered: omp takes that answer to mean that no `hello` is
// coming.
const CONPTY_START = "\x1b[c\x1b[?1004h\x1b[?9001h";
const CONPTY_REPLY = "\x1b[?1;2c";

/** Whether `text` has `query`, and the tail to prepend to the next chunk. */
export function findQuery(text: string, query: string): { found: boolean; rest: string } {
	return { found: text.includes(query), rest: text.slice(1 - query.length) };
}

// omp asks a Tern terminal what it can draw (TSP `hello`) and changes to plain text for the whole session when
// no answer comes within a second. A page that still mounts, or that a busy PC slows down, takes longer (12 such
// sessions from 2026-12-27 to 2026-12-30). So the host always answers at once, with what this Tern version
// answered last. omp ignores the page's own answer after that.
const HELLO_QUERY = '"q":"hello"';
const HELLO_KEY = "tern.hello";

/** The body of the TSP `hello` reply in `data`, what a page sends omp. */
export function findHelloReply(data: string): string | undefined {
	for (const [, body] of data.matchAll(/\x1b_tsp;r;(\{[^\x1b]*\})\x1b\\/g)) {
		try {
			if (JSON.parse(body).r === "hello") return body;
		} catch {
			// Not a whole message.
		}
	}
	return undefined;
}

/** The TSP message that answers `hello` with a remembered reply, at this width and theme. */
export function helloReply(body: string, cols: number, dark: boolean): string {
	return `\x1b_tsp;r;${JSON.stringify({ ...JSON.parse(body), cols, dark })}\x1b\\`;
}

/**
 * `data` for omp with the line breaks in bracketed pastes as carriage returns, as VS Code's terminal
 * sends them. Tern sends line feeds, and on Windows ConPTY turns those into Ctrl+Enter once omp has the
 * keyboard protocol on, also inside a paste, where omp drops them and joins the lines.
 */
export function pasteLineBreaks(data: string): string {
	if (!data.includes("\x1b[200~")) return data;
	return data.replace(/\x1b\[200~[^]*?\x1b\[201~/g, (paste) => paste.replace(/\r?\n/g, "\r"));
}

/**
 * `file` with its position taken off: `:line` or `:line:column` as tools print it, or `#L42` or `#L42C7`
 * as Tern's file chips write it. Of a range (`:10-20`, `#L10-L20`) the first line counts.
 */
export function splitLocation(target: string): { file: string; line?: number; column?: number } {
	const m = /^(.+?)(?::|#L)(\d+)(?:[:C](\d+))?(?:-L?\d+(?:C\d+)?)?$/.exec(target);
	if (!m) return { file: target };
	return { file: m[1], line: Number(m[2]), column: m[3] ? Number(m[3]) : undefined };
}

/** How Tern shows omp's chat, by the names of Tern's `mountSurface` options. */
export interface TernChat {
	chatWidth: "reading" | "full";
	chatStyle: "reader" | "spine" | "console";
	foldWork: boolean;
	foldThinking: boolean;
}

/** The chat settings under `omp.tern.` for Tern. A value Tern does not know counts as Tern's own default. */
export function ternChat(setting: (name: keyof TernChat) => unknown): TernChat {
	const style = setting("chatStyle");
	return {
		chatWidth: setting("chatWidth") === "full" ? "full" : "reading",
		chatStyle: style === "spine" || style === "console" ? style : "reader",
		foldWork: setting("foldWork") !== false,
		foldThinking: setting("foldThinking") === true,
	};
}

const CHAT_SETTINGS = ["chatWidth", "chatStyle", "foldWork", "foldThinking"].map((name) => `omp.tern.${name}`);

function themeKind(): "dark" | "light" {
	const kind = vscode.window.activeColorTheme.kind;
	return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight ? "light" : "dark";
}

let embeds: EmbedServer | undefined;

/** The server for local files in embeds, one per window. It listens from the first embed on. */
function embedServer(ctx: vscode.ExtensionContext, log: vscode.LogOutputChannel): EmbedServer {
	if (!embeds) {
		embeds = new EmbedServer(
			ctx.asAbsolutePath("media/embed"),
			path.join(os.tmpdir(), "omp-manager-embeds"),
			(text) => log.info(`[embeds] ${text}`),
			// In a remote window VS Code forwards the port.
			async (base) => (await vscode.env.asExternalUri(vscode.Uri.parse(base))).toString(true),
		);
		ctx.subscriptions.push(embeds);
	}
	return embeds;
}

let assets: Promise<string> | undefined;

/** The folder with the pinned Tern assets, downloading them when needed. Files that matched once are hashed again only after they changed. */
function ternAssets({ globalStorageUri, globalState }: vscode.ExtensionContext): Promise<string> {
	const root = globalStorageUri.fsPath;
	assets ??= (async () => {
		const dir = path.join(root, "tern", TERN_VERSION);
		const stamp = assetStamp(dir);
		if (stamp && stamp === globalState.get(CHECKED_KEY)) return dir;
		const ready = await Promise.all(TERN_ASSETS.map((a) => checkAsset(path.join(dir, a.name), a)));
		if (ready.every((s) => s === "ok")) {
			void globalState.update(CHECKED_KEY, stamp);
			return dir;
		}
		await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: `Downloading Tern's renderer ${TERN_VERSION}`, cancellable: true },
			async (progress, token) => {
				const abort = new AbortController();
				token.onCancellationRequested(() => abort.abort());
				let reported = 0;
				return ensureTernAssets(root, {
					signal: abort.signal,
					onProgress: (done, total) => {
						const pct = Math.floor((done / total) * 100);
						if (pct > reported) {
							progress.report({ increment: pct - reported, message: `${Math.round(done / 1e6)} of ${Math.round(total / 1e6)} MB` });
							reported = pct;
						}
					},
				});
			},
		);
		void globalState.update(CHECKED_KEY, assetStamp(dir));
		return dir;
	})();
	// A failed or cancelled download is tried again by the next Tern session.
	assets.then(
		() => removeOldVersions(root),
		() => (assets = undefined),
	);
	return assets;
}

export interface TernLaunch {
	/** The omp executable, its arguments, working folder and full environment. */
	file: string;
	args: string[];
	cwd?: string;
	env: Record<string, string>;
	preserveFocus?: boolean;
	/** Short id for log lines. */
	label: string;
	/** The tab's title until omp sets one. */
	title?: string;
	/** Another tab opens over this one at once. */
	covered?: boolean;
	/** Where omp finds the notes the user made on embeds. */
	notesFile: string;
	/** Notes that waited in this session before the window closed. */
	notes?: readonly Note[];
}

/** A session drawn by Tern's renderer in an editor tab. */
export class TernHost implements SessionHost, vscode.Disposable {
	readonly renderer = "tern";
	readonly processId: Promise<number | undefined>;
	private resolvePid!: (pid: number | undefined) => void;
	private readonly panel: vscode.WebviewPanel;
	private readonly media: vscode.Uri;
	private proc: Pty | undefined;
	/** Settles when omp has exited. */
	private exited: Promise<void> | undefined;
	private procExited = false;
	/** What the tab says about an omp that did not start or exited with an error. */
	private exitMessage: string | undefined;
	/** The panel is gone; VS Code throws on most of its members now. */
	private disposed = false;
	/** Tern could not draw the session; the panel says so and offers a terminal. */
	private failed = false;
	private ready = false;
	/** The page lost its graphics device and is loaded again once the tab shows. */
	private lost = false;
	/** The page is there but its tab is hidden: it loads Tern once the tab shows. */
	private waiting = false;
	/** How often the page was loaded: VS Code loads it again only when its HTML changes. */
	private loads = 0;
	/** The page mounts Tern for an omp that runs already and has none of its interface. */
	private remounting = false;
	/** A page has mounted Tern once. Until then `outbox` keeps all of omp's output for it. */
	private shown = false;
	/** omp wrote more than `outbox` keeps before a page mounted. */
	private missed = false;
	/** This session's `hello` reply is stored. */
	private helloStored = false;
	private startTimer: NodeJS.Timeout | undefined;
	private outbox = "";
	private messages = new WholeMessages();
	/** Whole messages of omp, while the files of their embeds are measured. */
	private whole = "";
	private outTimer: NodeJS.Timeout | undefined;
	private titleRest = "";
	private keyboardRest = "";
	private helloRest = "";
	/** The size omp has. */
	private size: { cols: number; rows: number };
	/** The page has reported its size. */
	private measured = false;
	private readonly modes = new TerminalModes();
	/** The embeds in omp's output, for the page to put frames on. */
	private readonly embedNames = new EmbedNames();
	/** The notes on embeds that wait for the user's next message. */
	private readonly pending: PendingNotes;
	private readonly pictures = new MarkdownPictures((src) => embedServer(this.ctx, this.log).picture(src, this.folder));
	/** Output waits until the files of new embeds are measured: Tern takes a box's size only with the box. */
	private measuring = false;
	/** omp wants focus reports. */
	private focusReports = false;
	/** The page has the keyboard focus; undefined until it says so, and until then its tab counts. */
	private focused: boolean | undefined;
	private readonly decoder = new TextDecoder();
	private readonly encoder = new TextEncoder();
	private readonly disposables: vscode.Disposable[] = [];
	private readonly closed = new vscode.EventEmitter<void>();
	/**
	 * Fires when the tab closes. An omp that exits with an error leaves the tab open with its last
	 * output, unlike in a VS Code terminal, whose tab closes on any exit code.
	 */
	readonly onDidClose = this.closed.event;
	private readonly exit = new vscode.EventEmitter<number>();
	/** omp exited, with this code. The tab stays open, except after 0. */
	readonly onDidExit = this.exit.event;
	private readonly reopen = new vscode.EventEmitter<void>();
	/** The user asked to open this session in a VS Code terminal instead (Tern could not draw it). */
	readonly onDidRequestTerminal = this.reopen.event;
	private readonly failure = new vscode.EventEmitter<void>();
	/** Tern cannot draw the session; the tab says why and offers a terminal. */
	readonly onDidFail = this.failure.event;
	private readonly notesChange = new vscode.EventEmitter<void>();
	readonly onDidChangeNotes = this.notesChange.event;

	constructor(
		private readonly ctx: vscode.ExtensionContext,
		private readonly pty: { spawn(file: string, args: string[], options: PtyOptions): Pty },
		private readonly launch: TernLaunch,
		private readonly log: vscode.LogOutputChannel,
	) {
		this.pending = new PendingNotes(
			launch.notesFile,
			() => {
				this.postNotes();
				this.notesChange.fire();
			},
			launch.notes,
		);
		// Not Promise.withResolvers: VS Code 1.90's extension host runs Node 20.
		this.processId = new Promise((resolve) => (this.resolvePid = resolve));
		this.size = ctx.globalState.get<{ cols: number; rows: number }>(SIZE_KEY) ?? FIRST_SIZE;
		const media = vscode.Uri.joinPath(ctx.extensionUri, "media");
		// A file: URI, like the asset URIs start() hands out: global storage can have another scheme
		// (vscode-userdata), and a root of another scheme serves nothing (HTTP 401).
		const assetDir = vscode.Uri.file(path.join(ctx.globalStorageUri.fsPath, "tern", TERN_VERSION));
		this.panel = vscode.window.createWebviewPanel(
			TERN_VIEW_TYPE,
			launch.title || "omp",
			{ viewColumn: vscode.ViewColumn.Active, preserveFocus: launch.preserveFocus },
			{ enableScripts: true, retainContextWhenHidden: true, enableFindWidget: false, localResourceRoots: [media, assetDir] },
		);
		this.panel.iconPath = vscode.Uri.joinPath(media, "omp-new-session.svg");
		this.media = media;
		this.load();
		// Once the caller listens to this host's events.
		this.startTimer = setTimeout(() => this.startOmp());
		this.disposables.push(
			this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m)),
			this.panel.onDidDispose(() => this.onPanelDisposed()),
			this.panel.onDidChangeViewState(() => {
				if (this.lost && this.panel.visible) this.reload();
				if (this.waiting && this.panel.visible) {
					this.waiting = false;
					void this.start(true);
				}
				// No page yet to say so.
				if (this.focused === undefined) this.reportFocus();
				if (this.panel.active) this.post({ type: "focus" });
			}),
			vscode.window.onDidChangeActiveColorTheme(() => this.post({ type: "theme", theme: themeKind() })),
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration("omp.tern.vscodeKeys")) this.post({ type: "keys", chords: this.chords() });
				if (CHAT_SETTINGS.some((name) => e.affectsConfiguration(name))) this.post({ type: "chat", chat: this.chat() });
			}),
		);
	}

	private load(): void {
		this.ready = false;
		this.lost = false;
		this.waiting = false;
		this.loads++;
		this.panel.webview.html = this.html();
	}

	/** A fresh page for the running omp, after the old one lost its graphics device. */
	private reload(): void {
		this.log.info(`[${this.launch.label}] loading Tern again`);
		this.load();
	}

	private html(): string {
		const webview = this.panel.webview;
		const script = webview.asWebviewUri(vscode.Uri.joinPath(this.media, "tern.js"));
		const csp = webview.cspSource;
		// Tern fetches pinned Noto faces from GitHub for scripts its built-in fonts lack (CJK and others).
		return `<!doctype html>
<html lang="en" data-load="${this.loads}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${csp} 'wasm-unsafe-eval'; connect-src ${csp} http://127.0.0.1:* http://localhost:* https://raw.githubusercontent.com; style-src ${csp} 'unsafe-inline'; img-src ${csp} data: blob:; font-src ${csp} data:; frame-src http: https:;">
<style>
html { scrollbar-color: auto; }
html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: var(--vscode-editor-background); }
#stage { position: fixed; inset: 0; }
/* The bar of waiting notes has room of its own, so it covers neither the chat nor omp's input box. Its buttons stand on the
   left: VS Code's notifications cover the right. */
.noted #stage, .noted #embeds { bottom: 30px; }
#notes { position: fixed; inset: auto 0 0; z-index: 2; box-sizing: border-box; height: 30px; display: flex; align-items: center; gap: 8px; padding: 0 8px;
	font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-editorWidget-foreground); background: var(--vscode-editorWidget-background); border-top: 1px solid var(--vscode-editorWidget-border, transparent); }
#notes[hidden], #notes [hidden] { display: none; }
#notes button { flex: none; font: inherit; padding: 1px 8px; border: 1px solid transparent; border-radius: 2px; color: inherit; background: transparent; cursor: pointer; }
#notes button:hover { background: var(--vscode-toolbar-hoverBackground); }
#notes button:focus-visible, #notes input:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
#notes .toggle { flex: 0 1 auto; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
#notes .toggle::before { content: "▴"; display: inline-block; width: 1.3em; }
#notes .toggle[aria-expanded="true"]::before { content: "▾"; }
#notes .send { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
#notes .send:hover { background: var(--vscode-button-hoverBackground); }
#notes .send:disabled { opacity: 0.5; cursor: default; }
#notes ul { position: absolute; inset: auto 0 100%; box-sizing: border-box; max-height: 50vh; overflow: auto; margin: 0; padding: 4px 8px; list-style: none; background: var(--vscode-editorWidget-background); border-top: 1px solid var(--vscode-editorWidget-border, transparent); box-shadow: 0 -4px 12px var(--vscode-widget-shadow, transparent); }
#notes li { display: flex; align-items: center; gap: 8px; padding: 2px 0; }
#notes li span { flex: 0 1 auto; max-width: 55%; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; direction: rtl; color: var(--vscode-descriptionForeground); }
#notes li.pick span { flex: 1; max-width: none; text-align: left; color: inherit; }
#notes input { flex: 1; min-width: 80px; font: inherit; padding: 2px 6px; border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); }
canvas { display: block; width: 100%; height: 100%; outline: none; }
/* Frames of embeds, placed by tern.js over the boxes Tern draws for them. */
#embeds { position: fixed; inset: 0; overflow: clip; pointer-events: none; }
#embeds iframe { position: absolute; border: 0; border-radius: 8px; background: var(--vscode-editor-background); pointer-events: auto; }
#embeds iframe.chat { pointer-events: none; }
#embeds iframe.gone { display: none; }
/* Fills the tab until Escape. */
#embeds iframe.big { left: 0 !important; top: 0 !important; width: 100% !important; height: 100% !important; z-index: 1; border-radius: 0; }
#embeds.lost iframe:not(.docked, .big) { visibility: hidden; }
#embeds iframe.docked { left: auto !important; top: 38px !important; right: 12px; box-sizing: border-box; width: min(400px, 60vw) !important; height: auto !important; aspect-ratio: 16 / 9; border-radius: 0; border: 1px solid var(--vscode-editorWidget-border, transparent); border-top: 0; }
#embeds iframe.docked.sound { aspect-ratio: auto; height: 72px !important; }
#dock { position: fixed; top: 12px; right: 12px; box-sizing: border-box; width: min(400px, 60vw); height: 26px; display: flex; align-items: center; gap: 8px; padding: 0 4px 0 8px;
	font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-editorWidget-foreground); background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-editorWidget-border, transparent); }
#dock[hidden] { display: none; }
#dock span { flex: 1; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
#dock button { font: inherit; padding: 0 6px; border: 0; border-radius: 4px; color: inherit; background: transparent; cursor: pointer; }
#dock button:hover { background: var(--vscode-toolbar-hoverBackground); }
#dock button:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
#status { position: fixed; inset: 0; display: none; place-content: center; justify-items: center; gap: 12px; padding: 24px; text-align: center;
	font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-descriptionForeground); white-space: pre-line; }
#status.shown { display: grid; }
#status.error { color: var(--vscode-foreground); background: var(--vscode-editor-background); }
#status .message { max-width: 60ch; }
#status .actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; }
#status button { display: none; font: inherit; padding: 4px 12px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 2px;
	color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }
#status button:hover { background: var(--vscode-button-hoverBackground); }
#status.gpu .reopen { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
#status.gpu .reopen:hover { background: var(--vscode-button-secondaryHoverBackground); }
#status button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
#status.offer .reopen, #status.gpu .restart { display: inline-block; }
#status.banner { inset: auto 0 0 0; display: block; padding: 6px 12px; text-align: start; color: var(--vscode-foreground);
	background: var(--vscode-editorWidget-background); border-top: 1px solid var(--vscode-editorWidget-border, transparent); }
</style>
</head>
<body>
<div id="stage"><canvas id="tern" tabindex="0"></canvas></div>
<div id="embeds"></div>
<div id="dock" hidden><span></span><button type="button" title="Stop and close" aria-label="Stop and close">✕</button></div>
<section id="notes" aria-label="Notes for your next message" hidden><ul hidden></ul><button type="button" class="toggle" aria-expanded="false" title="Show, change or delete them"></button><button type="button" class="send" title="Send them without waiting for a message of yours">Send now</button></section>
<div id="status" role="status"><div class="message"></div><div class="actions"><button type="button" class="restart">Restart VS Code's Graphics</button><button type="button" class="reopen">Reopen in VS Code Terminal</button></div></div>
<script type="module" src="${script}"></script>
</body>
</html>`;
	}

	/** The notes on embeds that wait for the user's next message. */
	get notes(): readonly Note[] {
		return this.pending.list;
	}

	private postNotes(): void {
		this.post({ type: "notes", notes: this.pending.list, state: this.pending.state });
	}

	private post(message: unknown): void {
		if (this.ready) void this.panel.webview.postMessage(message);
	}

	private chords() {
		const { chords, invalid } = parseChords(vscode.workspace.getConfiguration("omp").get<unknown[]>("tern.vscodeKeys", []));
		if (invalid.length) this.log.warn(`omp.tern.vscodeKeys: ignoring ${invalid.map((k) => JSON.stringify(k)).join(", ")}, which name no key`);
		return chords;
	}

	private chat() {
		const config = vscode.workspace.getConfiguration("omp.tern");
		return ternChat((name) => config.get<unknown>(name));
	}

	private onMessage(m: { type?: string; [key: string]: unknown }): void {
		switch (m.type) {
			case "ready":
				this.ready = true;
				// Tern takes about 200 MB and up to a second in each tab. A restore opens many that nobody may look at.
				if (this.launch.covered) setTimeout(() => this.startInView(), COVER_WAIT_MS);
				else this.startInView();
				break;
			case "mounting":
				// The page takes output from here on. The first one gets all that omp wrote before it. A later one
				// ("Developer: Reload Webviews" gives a new page too) starts from omp's modes; what no page got is no
				// use to it, since omp sends its whole interface again to a Tern that does not know it.
				this.remounting = this.proc !== undefined && (this.shown || this.missed);
				this.post({ type: "embeds", addresses: this.embedNames.all() });
				this.postNotes();
				this.shown = true;
				if (!this.remounting) this.flush();
				else {
					this.outbox = this.whole = "";
					this.messages = new WholeMessages();
					this.post({ type: "output", data: this.encoder.encode(this.modes.replay()) });
				}
				break;
			case "mounted":
				if (this.remounting && !this.procExited) this.proc?.write(LOST_MESSAGE);
				this.remounting = false;
				this.failed = false;
				if (this.exitMessage) this.post({ type: "exited", message: this.exitMessage });
				break;
			case "lost":
				this.log.warn(`[${this.launch.label}] Tern lost its graphics device: ${String(m.message)}`);
				// A hidden tab waits: a driver reset takes the device of every tab, and each load takes a while.
				this.lost = true;
				if (this.panel.visible) this.reload();
				break;
			case "noAdapter":
				this.log.warn(`[${this.launch.label}] WebGPU finds no graphics adapter; the page keeps looking`);
				// omp goes on behind the message.
				break;
			case "restartGraphics":
				void this.restartGraphics();
				break;
			case "resize":
				this.resize(Number(m.cols), Number(m.rows));
				break;
			case "input":
				if (m.data instanceof Uint8Array && this.proc && !this.procExited) {
					const text = this.decoder.decode(m.data, { stream: true });
					this.rememberHello(text);
					this.proc.write(pasteLineBreaks(text));
				}
				break;
			case "focused":
				this.focused = m.focused === true;
				this.reportFocus();
				break;
			case "embed":
				void this.embed(m.id, String(m.url), (m.theme ?? {}) as EmbedTheme);
				break;
			case "note":
				this.pending.add(String(m.where), String(m.text));
				break;
			case "pick":
				this.pending.pick(String(m.name), m.on === true);
				break;
			case "editNote":
				this.pending.edit(Number(m.id), String(m.text));
				break;
			case "removeNote":
				this.pending.remove(Number(m.id));
				break;
			case "sendNotes":
				this.pending.send();
				break;
			case "openUrl":
				if (typeof m.url === "string") void this.openLink(m.url);
				break;
			case "failed":
				// omp runs unseen until the user reopens it elsewhere or closes the tab.
				this.log.error(`[${this.launch.label}] Tern could not draw this session: ${String(m.message)}`);
				// The assets may have gone or broken since they were checked (another window removed an old version).
				assets = undefined;
				void this.ctx.globalState.update(CHECKED_KEY, undefined);
				this.fail();
				break;
			case "reopen":
				this.reopen.fire();
				break;
			case "log":
				this.log.info(`[${this.launch.label}] ${String(m.text)}`);
				break;
		}
	}

	/** The folder that relative paths in replies start from. */
	private get folder(): string {
		return this.launch.cwd ?? os.homedir();
	}

	/** Gives the page an address for a local file a reply embeds. */
	private async embed(id: unknown, url: string, theme: EmbedTheme): Promise<void> {
		try {
			const embed = await embedServer(this.ctx, this.log).open(url, this.folder, theme);
			this.post({ type: "embedServed", id, ...embed });
		} catch (err) {
			this.log.error(`[${this.launch.label}] cannot show ${url}: ${err}`);
		}
	}

	private async restartGraphics(): Promise<void> {
		try {
			const pid = await restartGpuProcess();
			this.log.info(`[${this.launch.label}] ended VS Code's graphics process ${pid} on request; VS Code starts a new one`);
		} catch (err) {
			this.log.error(`[${this.launch.label}] could not restart VS Code's graphics process: ${err}`);
			this.post({ type: "graphicsNotRestarted", reason: err instanceof Error ? err.message : String(err) });
		}
	}

	private startInView(): void {
		if (this.disposed) return;
		if (this.panel.visible) void this.start();
		else this.waiting = true;
	}

	/** Has the page load Tern. `shown`: it waited for its tab to show. */
	private async start(shown = false): Promise<void> {
		let dir: string;
		try {
			dir = await ternAssets(this.ctx);
		} catch (err) {
			const reason = err instanceof Error && err.name === "AbortError" ? "The download was cancelled." : String(err instanceof Error ? err.message : err);
			this.log.error(`[${this.launch.label}] Tern's renderer is not available: ${reason}`);
			this.fail();
			this.post({ type: "failed", message: `Tern's renderer could not be downloaded.\n${reason}` });
			return;
		}
		const webview = this.panel.webview;
		const files = TERN_ASSETS.map((a) => path.join(dir, a.name));
		const [glue, wasm] = files.map((f) => webview.asWebviewUri(vscode.Uri.file(f)).toString());
		// VS Code hands a webview its files at about 250 MB/s, half a second for the module. This computer's own
		// network takes half of that. In a remote window it would be the other computer's.
		let near: string | undefined;
		const server = embedServer(this.ctx, this.log);
		try {
			if (vscode.env.remoteName === undefined) near = await server.share(files[1]);
			else await server.ready();
		} catch (err) {
			this.log.warn(`[${this.launch.label}] cannot serve files to Tern, so its module comes from VS Code and local pictures and videos do not show: ${err}`);
		}
		this.post({ type: "start", glue, wasm, near, shown, theme: themeKind(), chords: this.chords(), chat: this.chat() });
	}

	private fail(): void {
		this.failed = true;
		this.resolvePid(undefined);
		this.failure.fire();
	}

	private resize(cols: number, rows: number): void {
		if (!(cols > 0 && rows > 0)) return;
		if (cols !== this.size.cols || rows !== this.size.rows) {
			this.size = { cols, rows };
			if (!this.procExited) this.proc?.resize(cols, rows);
		}
		// The first size only: a window dragged wider reports hundreds.
		if (!this.measured) void this.ctx.globalState.update(SIZE_KEY, this.size);
		this.measured = true;
	}

	private startOmp(): void {
		const { file, args, cwd, env, label } = this.launch;
		let proc: Pty;
		try {
			// Without a folder, the home folder, as a VS Code terminal does; node-pty would take VS Code's install folder.
			const where = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
			proc = this.pty.spawn(file, args, { name: "xterm-256color", ...this.size, cwd: where, env, useConptyDll: true });
		} catch (err) {
			this.log.error(`[${label}] could not start ${file}: ${err}`);
			this.fail();
			// The page is still loading; it gets this once it has mounted.
			this.exitMessage = `omp could not start: ${err instanceof Error ? err.message : String(err)}`;
			return;
		}
		this.proc = proc;
		// On Windows the pid reads 0 until the pseudoconsole connected.
		const notePid = () => {
			if (proc.pid) this.resolvePid(proc.pid);
		};
		notePid();
		this.disposables.push(
			proc.onData((data) => {
				notePid();
				this.output(data);
			}),
		);
		// Kept past the panel: node-pty reports the exit after the kill a closed tab sends.
		this.exited = new Promise((resolve) => {
			const exit = proc.onExit(({ exitCode }) => {
				exit.dispose();
				this.procExited = true;
				this.resolvePid(undefined);
				this.flush();
				this.log.info(`[${label}] omp exited with code ${exitCode}`);
				resolve();
				this.onExit(exitCode);
			});
		});
	}

	private reportFocus(): void {
		if (this.focusReports && !this.procExited) this.proc?.write((this.focused ?? this.panel.active) ? FOCUS_IN : FOCUS_OUT);
	}

	private rememberHello(text: string): void {
		if (this.helloStored) return;
		const reply = findHelloReply(text);
		if (!reply) return;
		this.helloStored = true;
		void this.ctx.globalState.update(HELLO_KEY, { version: TERN_VERSION, reply });
	}

	/** Answers omp's `hello` for the page. */
	private answerHello(): void {
		const kept = this.ctx.globalState.get<{ version: string; reply: string }>(HELLO_KEY);
		const reply = kept?.version === TERN_VERSION ? kept.reply : TERN_HELLO;
		this.proc?.write(helloReply(reply, this.size.cols, themeKind() === "dark"));
	}

	private output(data: string): void {
		const { titles, rest } = parseTitles(this.titleRest + data);
		this.titleRest = rest;
		const title = titles.at(-1);
		if (title !== undefined) this.panel.title = title.trim() || "omp";
		if (data.includes(CONPTY_START)) this.proc?.write(CONPTY_REPLY);
		const keyboard = findQuery(this.keyboardRest + data, KEYBOARD_QUERY);
		this.keyboardRest = keyboard.rest;
		if (keyboard.found && !this.procExited) this.proc?.write(KEYBOARD_REPLY);
		const hello = findQuery(this.helloRest + data, HELLO_QUERY);
		this.helloRest = hello.rest;
		if (hello.found && !this.procExited) this.answerHello();
		const focusReports = this.modes.track(data).get(FOCUS_MODE);
		if (focusReports !== undefined) {
			this.focusReports = focusReports;
			// The state at once, as VS Code's terminal does; Tern reports only the next change.
			this.reportFocus();
		}
		if (this.missed && !this.shown) return;
		this.outbox += data;
		if (this.shown) {
			this.outTimer ??= setTimeout(() => this.flush(), OUTPUT_BATCH_MS);
			return;
		}
		if (this.outbox.length > UNSEEN_OUTPUT_MAX) {
			this.missed = true;
			this.outbox = "";
		}
	}

	private flush(): void {
		clearTimeout(this.outTimer);
		this.outTimer = undefined;
		if (!this.shown || this.measuring) return;
		this.whole += this.messages.read(this.outbox, this.procExited);
		this.outbox = "";
		if (!this.whole) return;
		const unmeasured = this.embedNames.unmeasured(this.whole);
		if (unmeasured.length) {
			this.measuring = true;
			void this.measure(unmeasured).then(() => {
				this.measuring = false;
				this.flush();
			});
			return;
		}
		const { text, added } = this.embedNames.read(this.whole);
		this.whole = "";
		if (added.length) this.post({ type: "embeds", addresses: added });
		this.post({ type: "output", data: this.encoder.encode(inPieces(this.pictures.read(text))) });
	}

	private async measure(urls: string[]): Promise<void> {
		const server = embedServer(this.ctx, this.log);
		await Promise.all(urls.map(async (url) => this.embedNames.measured(url, await server.box(url, this.folder))));
	}

	private onExit(exitCode: number): void {
		if (this.disposed) return;
		// A clean exit (`/exit`, Ctrl+D) closes the tab, as a VS Code terminal does; a failure stays readable.
		this.exit.fire(exitCode);
		if (exitCode === 0 && !this.failed) {
			this.panel.dispose();
			return;
		}
		this.exitMessage = `omp exited with code ${exitCode}.`;
		if (!this.failed) this.post({ type: "exited", message: this.exitMessage });
	}

	private onPanelDisposed(): void {
		clearTimeout(this.startTimer);
		this.disposed = true;
		this.ready = false;
		this.pending.dispose();
		if (this.proc && !this.procExited) this.proc.kill();
		this.resolvePid(undefined);
		this.closed.fire();
		for (const d of this.disposables) d.dispose();
		this.closed.dispose();
		this.exit.dispose();
		this.reopen.dispose();
		this.failure.dispose();
		this.notesChange.dispose();
	}

	/** The existing file a link without a scheme names, as written or with its `%XX` decoded. */
	private findFile(name: string): string | undefined {
		const decoded = name.replace(/(?:%[0-9a-f]{2})+/gi, (bytes) => {
			try {
				return decodeURIComponent(bytes);
			} catch {
				return bytes; // Not UTF-8, so the name has the percent sign itself.
			}
		});
		for (const n of [name, decoded]) {
			const file = /^~[\\/]/.test(n) ? path.join(os.homedir(), n.slice(2)) : path.resolve(this.folder, n);
			if (fs.existsSync(file)) return file;
		}
		return undefined;
	}

	/** http(s) and mail links open outside; file paths, with a `:line:column` when given, open in the editor. */
	private async openLink(url: string): Promise<void> {
		try {
			if (/^(https?|mailto):/i.test(url)) {
				await vscode.env.openExternal(vscode.Uri.parse(url));
				return;
			}
			let uri: vscode.Uri;
			let line: number | undefined;
			let column: number | undefined;
			if (/^file:/i.test(url)) {
				uri = vscode.Uri.parse(url);
				const m = /^L?(\d+)(?:[:,C](\d+))?(?:-L?\d+(?:C\d+)?)?$/i.exec(uri.fragment);
				if (m) [line, column] = [Number(m[1]), m[2] ? Number(m[2]) : undefined];
				uri = uri.with({ fragment: "", query: "" });
			} else {
				const loc = splitLocation(url);
				const file = this.findFile(loc.file);
				if (!file) {
					this.log.info(`[${this.launch.label}] not opening ${url}: no such file`);
					return;
				}
				uri = vscode.Uri.file(file);
				({ line, column } = loc);
			}
			if (fs.existsSync(uri.fsPath) && fs.statSync(uri.fsPath).isDirectory()) {
				await vscode.commands.executeCommand("revealInExplorer", uri);
				return;
			}
			const at = line ? new vscode.Position(line - 1, Math.max(0, (column ?? 1) - 1)) : undefined;
			await vscode.commands.executeCommand("vscode.open", uri, at ? { selection: new vscode.Range(at, at) } : undefined);
		} catch (err) {
			this.log.warn(`[${this.launch.label}] could not open ${url}: ${err}`);
		}
	}

	/** omp was started; false when it could not be. */
	get started(): boolean {
		return this.proc !== undefined;
	}

	show(preserveFocus?: boolean): void {
		if (!this.disposed) this.panel.reveal(this.panel.viewColumn, preserveFocus);
	}

	isInView(): boolean {
		return !this.disposed && this.panel.visible;
	}

	isActive(): boolean {
		return !this.disposed && this.panel.active;
	}

	/** Closes the tab and ends omp; resolves once omp has exited. */
	async close(): Promise<void> {
		const exited = this.exited;
		this.panel.dispose();
		if (exited) await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, EXIT_WAIT_MS))]);
	}

	dispose(): void {
		this.panel.dispose();
	}
}
