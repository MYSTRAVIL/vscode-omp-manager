import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { EmbedNames, type EmbedTheme, EmbedServer } from "./embeds";
import type { SessionHost } from "./hosts";
import type { Pty, PtyOptions } from "./pty";
import { restartGpuProcess } from "./gpuProcess";
import { checkAsset, ensureTernAssets, removeOldVersions, TERN_ASSETS, TERN_HELLO, TERN_VERSION } from "./ternAssets";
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
// omp starts at the size Tern reports, normally within 1 to 8 s. A page that does not draw for longer must not
// hold it back: a phone that asked for the session gives up after a minute (seen 2026-12-28, 69 s, nobody at
// the PC). omp then starts at this size, and the page gets what it missed once it draws.
const PAGE_WAIT_MS = 10_000;
const UNSEEN_COLS = 120;
const UNSEEN_ROWS = 40;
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

/** The folder with the pinned Tern assets, downloading them once per window when needed. */
function ternAssets(storage: vscode.Uri): Promise<string> {
	assets ??= (async () => {
		const root = storage.fsPath;
		const dir = path.join(root, "tern", TERN_VERSION);
		const ready = await Promise.all(TERN_ASSETS.map((a) => checkAsset(path.join(dir, a.name), a)));
		if (ready.every((s) => s === "ok")) return dir;
		return vscode.window.withProgress(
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
	})();
	// A failed or cancelled download is tried again by the next Tern session.
	assets.then(
		() => removeOldVersions(storage.fsPath),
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
	/** What the tab says about an omp that exited with an error. */
	private exitMessage: string | undefined;
	/** The panel is gone; VS Code throws on most of its members now. */
	private disposed = false;
	/** Tern could not draw the session; the panel says so and offers a terminal. */
	private failed = false;
	private ready = false;
	/** The page lost its graphics device and is loaded again once the tab shows. */
	private lost = false;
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
	private pageTimer: NodeJS.Timeout | undefined;
	private outbox = "";
	private outTimer: NodeJS.Timeout | undefined;
	private titleRest = "";
	private keyboardRest = "";
	private helloRest = "";
	/** The width omp has. */
	private cols = UNSEEN_COLS;
	private readonly modes = new TerminalModes();
	/** The embeds in omp's output, for the page to put frames on. */
	private readonly embedNames = new EmbedNames();
	/** omp wants focus reports. */
	private focusReports = false;
	/** The page has the keyboard focus; undefined until it says so. */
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

	constructor(
		private readonly ctx: vscode.ExtensionContext,
		private readonly pty: { spawn(file: string, args: string[], options: PtyOptions): Pty },
		private readonly launch: TernLaunch,
		private readonly log: vscode.LogOutputChannel,
	) {
		// Not Promise.withResolvers: VS Code 1.90's extension host runs Node 20.
		this.processId = new Promise((resolve) => (this.resolvePid = resolve));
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
		this.pageTimer = setTimeout(() => this.startUnseen(), PAGE_WAIT_MS);
		this.disposables.push(
			this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m)),
			this.panel.onDidDispose(() => this.onPanelDisposed()),
			this.panel.onDidChangeViewState(() => {
				if (this.lost && this.panel.visible) this.reload();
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
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${csp} 'wasm-unsafe-eval'; connect-src ${csp} https://raw.githubusercontent.com; style-src ${csp} 'unsafe-inline'; img-src ${csp} data: blob:; font-src ${csp} data:; frame-src http: https:;">
<style>
html { scrollbar-color: auto; }
html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: var(--vscode-editor-background); }
#stage { position: fixed; inset: 0; }
canvas { display: block; width: 100%; height: 100%; outline: none; }
/* Frames of embeds, placed by tern.js over the boxes Tern draws for them. */
#embeds { position: fixed; inset: 0; overflow: clip; pointer-events: none; }
#embeds iframe { position: absolute; border: 0; border-radius: 8px; background: var(--vscode-editor-background); pointer-events: auto; }
#embeds iframe.chat { pointer-events: none; }
#embeds iframe.gone { display: none; }
#embeds.lost iframe:not(.docked) { visibility: hidden; }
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
<div id="status" role="status"><div class="message"></div><div class="actions"><button type="button" class="restart">Restart VS Code's Graphics</button><button type="button" class="reopen">Reopen in VS Code Terminal</button></div></div>
<script type="module" src="${script}"></script>
</body>
</html>`;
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
				void this.start();
				break;
			case "mounting":
				// The page takes output from here on. The first one gets all that omp wrote before it. A later one
				// ("Developer: Reload Webviews" gives a new page too) starts from omp's modes; what no page got is no
				// use to it, since omp sends its whole interface again to a Tern that does not know it.
				this.remounting = this.proc !== undefined && (this.shown || this.missed);
				this.post({ type: "embeds", addresses: this.embedNames.all() });
				this.shown = true;
				if (!this.remounting) this.flush();
				else {
					this.outbox = "";
					this.post({ type: "output", data: this.encoder.encode(this.modes.replay()) });
				}
				break;
			case "mounted":
				if (this.remounting && !this.procExited) this.proc?.write(LOST_MESSAGE);
				this.remounting = false;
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
				// A running omp goes on behind the message. Without one the session counts as failed until Tern draws.
				if (!this.proc) this.fail();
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
			case "openUrl":
				if (typeof m.url === "string") void this.openLink(m.url);
				break;
			case "failed":
				// omp has not started, or runs unseen until the user reopens it elsewhere or closes the tab.
				this.log.error(`[${this.launch.label}] Tern could not draw this session: ${String(m.message)}`);
				// The assets may have gone since this window checked them (another window removed an old version).
				assets = undefined;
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

	/** Gives the page an address for a local file a reply embeds. */
	private async embed(id: unknown, url: string, theme: EmbedTheme): Promise<void> {
		try {
			const embed = await embedServer(this.ctx, this.log).open(url, this.launch.cwd ?? os.homedir(), theme);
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

	private async start(): Promise<void> {
		let dir: string;
		try {
			dir = await ternAssets(this.ctx.globalStorageUri);
		} catch (err) {
			const reason = err instanceof Error && err.name === "AbortError" ? "The download was cancelled." : String(err instanceof Error ? err.message : err);
			this.log.error(`[${this.launch.label}] Tern's renderer is not available: ${reason}`);
			this.fail();
			this.post({ type: "failed", message: `Tern's renderer could not be downloaded.\n${reason}` });
			return;
		}
		const webview = this.panel.webview;
		const [glue, wasm] = TERN_ASSETS.map((a) => webview.asWebviewUri(vscode.Uri.file(path.join(dir, a.name))).toString());
		this.post({ type: "start", glue, wasm, theme: themeKind(), chords: this.chords(), chat: this.chat() });
	}

	private fail(): void {
		this.failed = true;
		this.resolvePid(undefined);
		this.failure.fire();
	}

	/** Starts omp at the grid size Tern reports first, and resizes it after. */
	private resize(cols: number, rows: number): void {
		if (!(cols > 0 && rows > 0)) return;
		this.cols = cols;
		if (!this.proc) this.startOmp(cols, rows);
		else if (!this.procExited) this.proc.resize(cols, rows);
	}

	/** Tern has not drawn in time: omp starts without it. */
	private startUnseen(): void {
		const page = this.failed ? "it cannot draw" : this.ready ? "its page loaded" : "its page has not loaded";
		this.log.warn(`[${this.launch.label}] Tern reported no size within ${PAGE_WAIT_MS / 1000} s (${page}); starting omp without it`);
		this.startOmp(UNSEEN_COLS, UNSEEN_ROWS);
	}

	private startOmp(cols: number, rows: number): void {
		clearTimeout(this.pageTimer);
		if (this.disposed) return;
		const { file, args, cwd, env, label } = this.launch;
		let proc: Pty;
		try {
			// Without a folder, the home folder, as a VS Code terminal does; node-pty would take VS Code's install folder.
			const where = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
			proc = this.pty.spawn(file, args, { name: "xterm-256color", cols, rows, cwd: where, env, useConptyDll: true });
		} catch (err) {
			this.log.error(`[${label}] could not start ${file}: ${err}`);
			this.fail();
			this.post({ type: "exited", message: `omp could not start: ${err instanceof Error ? err.message : String(err)}` });
			return;
		}
		this.proc = proc;
		// Tern draws after all: an adapter turned up.
		this.failed = false;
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
		if (this.focusReports && this.focused !== undefined && !this.procExited) this.proc?.write(this.focused ? FOCUS_IN : FOCUS_OUT);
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
		this.proc?.write(helloReply(reply, this.cols, themeKind() === "dark"));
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
		if (!this.outbox || !this.shown) return;
		const { text, rest, added } = this.embedNames.read(this.outbox, this.procExited);
		this.outbox = rest;
		if (added.length) this.post({ type: "embeds", addresses: added });
		if (text) this.post({ type: "output", data: this.encoder.encode(text) });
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
		clearTimeout(this.pageTimer);
		this.disposed = true;
		this.ready = false;
		if (this.proc && !this.procExited) this.proc.kill();
		this.resolvePid(undefined);
		this.closed.fire();
		for (const d of this.disposables) d.dispose();
		this.closed.dispose();
		this.exit.dispose();
		this.reopen.dispose();
		this.failure.dispose();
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
			const file = /^~[\\/]/.test(n) ? path.join(os.homedir(), n.slice(2)) : path.resolve(this.launch.cwd ?? os.homedir(), n);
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

	/** The process this host started, while it runs. */
	get pid(): number | undefined {
		return this.procExited ? undefined : this.proc?.pid || undefined;
	}

	/** omp was started; false while Tern loads and when it could not draw the session. */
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
