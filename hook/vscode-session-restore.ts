// Oh My Pi extension: report which session each VS Code terminal runs, and what it is doing.
//
// The OMP Session Manager VS Code extension (vscode-omp-manager) bundles this file with
// @mystravil/omp-session-core into `out/hook/vscode-session-restore.js` and passes the
// bundle to every omp it launches with `-e`. Installed as a global omp extension, the
// bundle also reports for omp started by hand in a VS Code shell terminal; loading it
// twice writes the same record twice, which is harmless.
//
// omp-session-core follows the session (start, /new, /resume, /fork, /clear, branches, omp
// moving it to a new file, and `/move` or `omp mv` moving it to another directory) and what
// it does (busy, idle, waiting on an `ask` answer, a tool approval or a plan review). This
// file writes each state the core publishes to
// `<agentDir>/vscode-terminals/<key>.json`. The key is OMP_VSCODE_TERMINAL when the VS Code
// extension launched omp. Otherwise it is `pid-<pid>`, and the extension adopts the shell
// terminal whose pid matches our parent pid, or on Windows our restart launcher's parent.

import * as fs from "node:fs";
import * as path from "node:path";
import {
	type OmpExtensionApi,
	type SessionStateV1,
	type TerminalIdentity,
	startSessionCore,
} from "@mystravil/omp-session-core";

const MAP_DIRNAME = "vscode-terminals";
const EXIT_TAIL_BYTES = 64 * 1024;

/** idle: waiting for a prompt. working: the agent loop runs. waiting: blocked on the user's answer, a tool approval or a plan review. */
export type SessionState = "idle" | "working" | "waiting";

/** Where a session's record goes, and what it records about the terminal. */
interface Target {
	file: string;
	sessionFile: string;
	terminal: TerminalIdentity;
}

// The core gives `terminal` only to a session with a UI in a TTY that is not a subagent:
// the only kind that runs in a VS Code terminal. A session omp does not save has no file
// to restore.
function targetOf(state: SessionStateV1 | undefined): Target | null {
	const terminal = state?.terminal;
	const sessionFile = state?.sessionFile;
	if (!terminal || !sessionFile) return null;
	const key = terminal.vscodeTerminal || `pid-${terminal.pid}`;
	// The key becomes a file name; refuse anything that could leave the directory.
	if (!/^[\w-]+$/.test(key)) return null;
	// sessionFile = <agentDir>/sessions/<bucket>/<file>.jsonl -> climb three levels.
	const agentDir = path.dirname(path.dirname(path.dirname(sessionFile)));
	return { file: path.join(agentDir, MAP_DIRNAME, `${key}.json`), sessionFile, terminal };
}

function stateOf(state: SessionStateV1): SessionState {
	if (state.waitingOn) return "waiting";
	return state.status === "busy" ? "working" : "idle";
}

function write(state: SessionStateV1 | undefined): void {
	const target = targetOf(state);
	if (!state || !target) return;
	const { file, terminal } = target;
	const record = {
		terminalId: terminal.vscodeTerminal,
		pid: terminal.pid,
		ppid: terminal.ppid,
		launcherPpid: terminal.launcherPpid,
		sessionFile: target.sessionFile,
		sessionId: state.sessionId,
		cwd: state.cwd,
		state: stateOf(state),
		updatedAt: state.at,
	};
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const json = JSON.stringify(record, null, 2);
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, json);
	try {
		replace(tmp, file, json);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

// Windows refuses to replace a file another process has open (the VS Code watcher reading
// it, antivirus), which fails the rename with EPERM. Retry briefly, then write in place:
// a reader can catch that write half done, but the watcher fires again once it completes.
const RENAME_ATTEMPTS = 5;
const RENAME_RETRY_MS = 10;
function replace(tmp: string, file: string, json: string): void {
	for (let attempt = 1; ; attempt++) {
		try {
			fs.renameSync(tmp, file);
			return;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw err;
			if (attempt === RENAME_ATTEMPTS) break;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_MS);
		}
	}
	fs.writeFileSync(file, json);
}

// A full VS Code shutdown records a caught SIGHUP; a crash records a fatal exit.
// Those keep the record so VS Code does not treat the session as closed by hand.
function exitedDeliberately(sessionFile: string): boolean {
	let fd: number | undefined;
	try {
		fd = fs.openSync(sessionFile, "r");
		const size = fs.fstatSync(fd).size;
		const length = Math.min(size, EXIT_TAIL_BYTES);
		const bytes = Buffer.allocUnsafe(length);
		const bytesRead = fs.readSync(fd, bytes, 0, length, size - length);
		const lines = bytes.subarray(0, bytesRead).toString("utf8").split("\n");
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i].trim();
			if (!line.includes('"session_exit"')) continue;
			try {
				const data = JSON.parse(line)?.data;
				return !(data?.kind === "fatal" || (data?.kind === "signal" && data?.reason === "sighup"));
			} catch {
				// The initial partial line is irrelevant.
			}
		}
	} catch (err) {
		// No file: omp ended before the first prompt, so there is nothing to restore. Any other
		// error keeps the record; VS Code prunes records of dead processes.
		return (err as NodeJS.ErrnoException).code === "ENOENT";
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
	return false;
}

function forget(state: SessionStateV1 | undefined): void {
	const target = targetOf(state);
	if (!target || !exitedDeliberately(target.sessionFile)) return;
	fs.rmSync(target.file, { force: true });
}

// A throw in an omp handler is logged against the session. Reporting is best effort,
// so it never throws.
function safely(fn: () => void): void {
	try {
		fn();
	} catch {
		// The next state rewrites the record.
	}
}

// What an `<iframe>` in a reply can show in a Tern tab of omp-manager, beyond what omp tells the agent.
const EMBEDS = `# Embeds in this chat
An \`<iframe src="…" title="…"></iframe>\` alone on its line also shows local files. The path is relative to the working directory, with spaces as they are. All of these need \`<iframe>\`; \`<img>\` shows only a plain picture:
- Video and audio play: \`<iframe src="out/my clip.mp4" title="…"></iframe>\`, or \`voice.mp3\`. \`#t=83\` or \`#t=1:23\` after the name opens at that moment, \`#t=83,95\` plays only that part. Pointing out moments in a video? One embed per moment.
- Two pictures or two videos under a slider: \`<iframe src="before.png?vs=after.png" title="…"></iframe>\`.
- Pictures to choose from or to go through: \`<iframe src="looks/*.webp" title="…"></iframe>\`, or \`src="a.png?set=b.png|c.png"\`. They show one at a time with a row of small ones; each picture the user picked arrives in his message as a line \`Pick: looks/b.webp\`. One picture works too, and \`<img>\` is enough when there is nothing to choose or comment.
- The user can write notes on all of these. They arrive in his message as \`out/clip.mp4 at 1:06.20 (frame 1986), spot 640,360 in 1280x720: text\`; spots and areas are pixels of that file.
- An \`<iframe>\` works only at the top level of a reply: inside \`:::columns\` or another \`:::\` block it shows as text. Pictures (\`<img>\`) from this computer show there too, so use columns for pictures side by side.
- HTML files run their scripts. They have no storage and cannot fetch other local files: put the data into the page.
Embed a file the user should see or hear now; otherwise name its path.`;

interface AgentStart {
	systemPrompt?: string[];
}

/** What the user is about to send. */
interface Input {
	text: string;
	source?: string;
}

/** More of omp's extension API than omp-session-core describes. */
interface Messenger {
	sendUserMessage?(text: string): unknown;
}
interface UiContext {
	ui?: { pasteToEditor?(text: string): void };
}

/** How often to look whether the user wants his notes sent without a message. */
const NOTES_POLL_MS = 300;
/** A command, or code omp runs itself: notes would become part of it. */
const COMMAND = /^\s*(?:[/!]|\$\$?\s)/;

/**
 * The notes the user made on embeds (src/notes.ts). Deleting the file takes them, so that of two copies of this hook only
 * one adds them. `asked`: only when he wants them sent now.
 */
function takeNotes(asked = false): string | undefined {
	const file = process.env.OMP_MANAGER_NOTES;
	if (!file) return undefined;
	try {
		const { text, send } = JSON.parse(fs.readFileSync(file, "utf8")) as { text: string; send?: boolean };
		if (asked && !send) return undefined;
		fs.rmSync(file);
		return text;
	} catch {
		return undefined; // None wait.
	}
}

export default function (pi: OmpExtensionApi): void {
	// First, so the core's state is current inside this file's own handlers.
	const core = startSessionCore(pi);
	core.onState((state) => safely(() => write(state)));
	// omp loads extensions concurrently and starts the session in those already loaded. When
	// another extension's copy of the core publishes the first state before this file
	// subscribes, this file's own session_start, which omp still sends it, writes that state.
	pi.on("session_start", () => safely(() => write(core.state())));
	pi.on("session_shutdown", () => safely(() => forget(core.state())));
	// Only the tab's own session: a subagent, or an omp that a tool starts, has no tab to show anything in.
	pi.on("before_agent_start", (event) => {
		const prompt = (event as AgentStart).systemPrompt;
		if (process.env.OMP_MANAGER_EMBEDS !== "1" || !core.state()?.terminal || !prompt || prompt.includes(EMBEDS)) return undefined;
		return { systemPrompt: [...prompt, EMBEDS] };
	});

	pi.on("input", (event) => {
		const { text, source } = event as Input;
		if (source !== "interactive" || !core.state()?.terminal || COMMAND.test(text)) return undefined;
		const notes = takeNotes();
		return notes ? { text: text.trim() ? `${text}\n\n${notes}` : notes } : undefined;
	});
	let timer: NodeJS.Timeout | undefined;
	pi.on("session_start", (_event, ctx) => {
		const { sendUserMessage } = pi as Messenger;
		if (!process.env.OMP_MANAGER_NOTES || !sendUserMessage) return;
		clearInterval(timer);
		timer = setInterval(() => {
			const notes = core.state()?.terminal && takeNotes(true);
			if (!notes) return;
			// Not sent after all: into the input box, so they are not lost.
			const keep = () => (ctx as UiContext).ui?.pasteToEditor?.(notes);
			try {
				void Promise.resolve(sendUserMessage.call(pi, notes)).catch(keep);
			} catch {
				keep();
			}
		}, NOTES_POLL_MS);
		timer.unref();
	});
	pi.on("session_shutdown", () => clearInterval(timer));
}
