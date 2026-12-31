import * as path from "node:path";
import * as vscode from "vscode";
import { normPath } from "./config";
import { FocusRequestHandler } from "./focusRequests";
import type { Renderer } from "./hosts";
import { LaunchRequestHandler } from "./launchRequests";
import { leaseState } from "./lease";
import { SessionIndex, type SessionInfo } from "./sessions";
import { systemNotify } from "./systemNotify";
import { type SessionCrash, SessionTracker, type StateChange } from "./tracker";
import { UsageService } from "./usage";
import { UsageMonitor } from "./usageMonitor";
import { listedFolders, OmpViewProvider, workspaceSessions } from "./views";

/** What `data-vscode-context` on a session row passes to its context menu commands. */
interface SessionContext {
	file?: unknown;
	id?: unknown;
}

function sessionFileOf(arg: SessionContext | undefined): string | undefined {
	return typeof arg?.file === "string" ? arg.file : undefined;
}

export function activate(context: vscode.ExtensionContext): void {
	const activatedAt = Date.now();
	const index = new SessionIndex({
		first: listedFolders,
		keep: { file: path.join(context.globalStorageUri.fsPath, "sessions.json"), version: String(context.extension.packageJSON.version) },
	});
	const usage = new UsageService();
	const tracker = new SessionTracker(context, context.asAbsolutePath("out/hook/vscode-session-restore.js"), index);

	/** `renderer`: draw it this way whatever `omp.renderer` says. */
	const newSession = async (renderer?: Renderer) => {
		const config = vscode.workspace.getConfiguration("omp");
		const mode = config.get<string>("newSessionCwd", "workspaceRoot");
		const folders = vscode.workspace.workspaceFolders ?? [];
		if (mode === "ask") {
			const picked = await vscode.window.showOpenDialog({
				canSelectFiles: false,
				canSelectFolders: true,
				defaultUri: folders[0]?.uri,
				openLabel: "Start omp here",
			});
			if (picked?.[0]) await tracker.open({ cwd: picked[0].fsPath, renderer });
			return;
		}
		const doc = vscode.window.activeTextEditor?.document;
		if (mode === "activeFileFolder" && doc?.uri.scheme === "file") {
			await tracker.open({ cwd: path.dirname(doc.uri.fsPath), renderer });
			return;
		}
		if (folders.length <= 1) {
			await tracker.open({ cwd: folders[0]?.uri.fsPath, renderer });
			return;
		}
		const picked = await vscode.window.showWorkspaceFolderPick({ placeHolder: "Start omp in which folder?" });
		if (picked) await tracker.open({ cwd: picked.uri.fsPath, renderer });
	};

	const openIn = (location: "editor" | "panel", renderer?: Renderer) => (arg: SessionContext | undefined) => {
		const file = sessionFileOf(arg);
		if (file) return tracker.open({ sessionFile: file, cwd: index.find(file)?.cwd, location, renderer });
	};

	// A session that stops working where you are not looking gets a notification. A question
	// also notifies from idle: omp ends the turn before it opens a plan review.
	const notify = ({ sessionFile, host, previous, state, workedMs }: StateChange) => {
		if (previous === undefined || state === "working" || (state === "idle" && previous !== "working")) return;
		const config = vscode.workspace.getConfiguration("omp");
		if (state === "waiting" ? !config.get<boolean>("notify.onInput", true) : !config.get<boolean>("notify.onFinish", true)) return;
		// Questions always notify; a quick reply finishing does not.
		const minMs = Math.max(0, config.get<number>("notify.minWorkSeconds", 10)) * 1000;
		if (state === "idle" && workedMs !== undefined && workedMs < minMs) return;
		const focused = vscode.window.state.focused;
		if (focused && host.isInView()) return;

		const title = index.find(sessionFile)?.title ?? "omp session";
		const text = state === "waiting" ? `"${title}" needs input` : `"${title}" finished`;
		const showInVsCode = () =>
			void vscode.window.showInformationMessage(text, "Show").then((choice) => {
				if (choice) host.show();
			});
		const style = config.get<string>("notify.style", "vscode");
		// A system notification is for when VS Code is in the background; a focused window gets its own.
		if (style === "vscode" || focused) {
			showInVsCode();
			return;
		}
		if (style === "both") showInVsCode();
		void systemNotify(vscode.env.appName, state === "waiting" ? "omp needs input" : "omp finished", title).then((shown) => {
			if (!shown && style === "system") showInVsCode();
		});
	};

	// A Tern tab in view says itself that omp exited; it closes only after 0.
	const reportCrash = ({ code, host, sessionFile, cwd }: SessionCrash) => {
		if (code && host.renderer === "tern" && vscode.window.state.focused && host.isInView()) return;
		const title = sessionFile && index.find(sessionFile)?.title;
		const what = code ? `omp exited with code ${code}` : "omp stopped unexpectedly";
		const text = title ? `${what} in "${title}"` : what;
		void vscode.window.showErrorMessage(text, ...(sessionFile ? ["Resume"] : []), "Show Log").then((choice) => {
			if (choice === "Resume") void tracker.open({ sessionFile, cwd, renderer: host.renderer });
			else if (choice) tracker.log.show();
		});
	};

	// Cycles through waiting sessions in open order, starting after the active one. A Tern tab
	// that is the active editor counts before the active terminal, which stays set while files have focus.
	const focusNextWaiting = () => {
		const open = [...tracker.openSessions().values()];
		const tern = open.findIndex((s) => s.host.renderer === "tern" && s.host.isActive());
		const active = tern >= 0 ? tern : open.findIndex((s) => s.host.isActive());
		const next = open.find((s, i) => i > active && s.state === "waiting") ?? open.find((s) => s.state === "waiting");
		if (next) next.host.show();
		else void vscode.window.showInformationMessage("No omp session needs input.");
	};

	const view = new OmpViewProvider(index, tracker, usage, (cwd) => void (cwd ? tracker.open({ cwd }) : newSession()));

	context.subscriptions.push(
		index,
		usage,
		tracker,
		view,
		new UsageMonitor(usage, context.globalState),
		tracker.onDidChangeState(notify),
		tracker.onDidCrash(reportCrash),
		// A running session the watcher missed is listed all the same.
		tracker.onDidChange(() => {
			for (const { file } of tracker.openSessions().values()) index.note(file);
		}),
		vscode.commands.registerCommand("omp.focusNextWaiting", focusNextWaiting),
		vscode.window.registerWebviewViewProvider("omp.main", view),
		vscode.commands.registerCommand("omp.newSession", () => newSession()),
		// The same command with the colored π icon, for the editor tab bar.
		vscode.commands.registerCommand("omp.newSessionFromEditorTitle", () => newSession()),
		vscode.commands.registerCommand("omp.newSessionInTern", () => newSession("tern")),
		vscode.commands.registerCommand("omp.newSessionInTerminal", () => newSession("terminal")),
		vscode.commands.registerCommand("omp.refresh", () => {
			void index.rescan().then(() => view.refreshSessions(true));
			return usage.refresh();
		}),
		vscode.commands.registerCommand("omp.resumeSession", async () => {
			const sortByCreated = vscode.workspace.getConfiguration("omp").get<string>("sessions.sortBy") === "created";
			// The picker opens at once and shows a busy bar until the first scan finishes.
			const picked = await vscode.window.showQuickPick<vscode.QuickPickItem & { session: SessionInfo }>(
				index.ensure().then(() =>
					workspaceSessions(index, tracker.openSessions()).map((s) => ({
						label: s.title,
						description: new Date(sortByCreated ? s.created : s.modified).toLocaleString(),
						detail: s.cwd,
						session: s,
					})),
				),
				{ placeHolder: "Resume an omp session", matchOnDetail: true },
			);
			if (picked) await tracker.open({ sessionFile: picked.session.file, cwd: picked.session.cwd });
		}),
		vscode.commands.registerCommand("omp.session.openInEditor", openIn("editor")),
		vscode.commands.registerCommand("omp.session.openInPanel", openIn("panel")),
		vscode.commands.registerCommand("omp.session.openInTern", openIn("editor", "tern")),
		vscode.commands.registerCommand("omp.session.openInTerminal", openIn("editor", "terminal")),
		vscode.commands.registerCommand("omp.session.copyId", (arg?: SessionContext) => {
			if (typeof arg?.id === "string") return vscode.env.clipboard.writeText(arg.id);
		}),
		vscode.commands.registerCommand("omp.session.copyPath", (arg?: SessionContext) => {
			const file = sessionFileOf(arg);
			if (file) return vscode.env.clipboard.writeText(file);
		}),
		vscode.commands.registerCommand("omp.session.reveal", (arg?: SessionContext) => {
			const file = sessionFileOf(arg);
			if (file) return vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(file));
		}),
		vscode.commands.registerCommand("omp.session.delete", async (arg?: SessionContext) => {
			const file = sessionFileOf(arg);
			if (!file) return;
			if (tracker.openSessions().has(normPath(file))) {
				void vscode.window.showWarningMessage("Close this session's terminal or Tern tab before deleting it.");
				return;
			}
			const info = index.find(file);
			const lease = info ? await leaseState([info.id]) : "unknown";
			if (lease === "held") {
				void vscode.window.showWarningMessage("An omp in another window or terminal is running this session. Close it before deleting the session.");
				return;
			}
			const title = info?.title ?? file;
			const what = "The session file and its subagent transcripts move to the trash.";
			const [detail, button] =
				lease === "free"
					? [what, "Delete"]
					: [`Could not check whether an omp in another window or terminal is running this session. Delete it only if none is.\n\n${what}`, "Delete Anyway"];
			const ok = await vscode.window.showWarningMessage(`Delete "${title}"?`, { modal: true, detail }, button);
			if (ok !== button) return;
			// Subagent transcripts live in a sibling directory named like the file without `.jsonl`.
			const dir = file.replace(/\.jsonl$/, "");
			for (const target of [file, dir]) {
				try {
					await vscode.workspace.fs.delete(vscode.Uri.file(target), { recursive: true, useTrash: true });
				} catch (err) {
					if (!(err instanceof vscode.FileSystemError && err.code === "FileNotFound")) throw err;
				}
			}
		}),
	);

	// Before the restore: its tabs take focus one after the other, and the sidebar need not wait for them.
	if (vscode.workspace.getConfiguration("omp").get<boolean>("focusOnStartup", false)) {
		void vscode.commands.executeCommand("workbench.view.extension.omp");
	}

	const restoreAndServe = async () => {
		await tracker.start();
		// Remote windows (SSH, WSL, containers) neither announce a handler nor take launch or focus requests.
		if (vscode.env.remoteName !== undefined) return;
		// Focus requests first: the handler file that announces them is written by the launch handler.
		const focusRequests = new FocusRequestHandler(tracker);
		context.subscriptions.push(focusRequests);
		focusRequests.start();
		const launchRequests = new LaunchRequestHandler(tracker, context.extension, activatedAt);
		context.subscriptions.push(launchRequests);
		await launchRequests.start();
	};
	// Not awaited: VS Code holds the other extensions back until this one, which starts with the window (`*`), is
	// active, and a restore takes seconds for each session.
	void restoreAndServe().catch((err) => tracker.log.error(`Could not restore the sessions or take requests: ${err instanceof Error ? err.stack : err}`));
}
