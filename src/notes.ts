import * as fs from "node:fs";
import * as path from "node:path";

// The notes and picks a user makes on the embeds of a Tern tab. They wait here until his next message takes them
// along. omp asks its extensions about each message before it sends it, so our hook (hook/vscode-session-restore.ts)
// adds them there: it reads the file kept up to date here, and deletes it. The file being gone says they are sent.

export interface Note {
	id: number;
	/** `pick`: a picture chosen from a set; `where` is its name. */
	kind: "note" | "pick";
	/** File, time and place. */
	where: string;
	text: string;
}

/** What the hook reads. `send`: the user wants them sent now, without a message of his own. */
export interface NotesFile {
	text: string;
	send?: true;
}

/** How soon the bar empties after a message took the notes. */
const TAKEN_POLL_MS = 250;
/** The hook looks for `send` a few times a second. An omp that has not taken the notes by then does not run it. */
const SEND_WAIT_MS = 5000;
const MAX_NOTES = 200;

/** One line without anything a terminal would obey. */
export const noteLine = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").trim().slice(0, 2000);

/** The notes as the agent reads them, one line each. */
export const notesText = (notes: readonly Note[]) =>
	notes.map(({ kind, where, text }) => (kind === "pick" ? `Pick: ${/\s/.test(where) ? `"${where}"` : where}` : text ? `${where}: ${text}` : where)).join("\n");

export class PendingNotes {
	private notes: Note[] = [];
	private nextId = 1;
	private timer: NodeJS.Timeout | undefined;
	/** When the user asked to send them now. */
	private sendingSince: number | undefined;
	/** omp did not take them when asked to. */
	private refused = false;

	/** `file`: where the hook finds them. `changed`: the list or what becomes of it is another. */
	constructor(
		private readonly file: string,
		private readonly changed: () => void,
		notes: readonly Note[] = [],
	) {
		for (const { kind, where, text } of notes) this.notes.push({ id: this.nextId++, kind, where, text });
		if (this.notes.length) this.write();
	}

	get list(): readonly Note[] {
		return this.notes;
	}

	get state(): "waiting" | "sending" | "refused" {
		return this.sendingSince !== undefined ? "sending" : this.refused ? "refused" : "waiting";
	}

	add(where: string, text: string): void {
		const note: Note = { id: this.nextId++, kind: "note", where: noteLine(where), text: noteLine(text) };
		this.change((notes) => (note.where && notes.length < MAX_NOTES ? [...notes, note] : notes));
	}

	/** Picks a picture, or takes the pick back. */
	pick(name: string, on: boolean): void {
		const where = noteLine(name);
		this.change((notes) => {
			const others = notes.filter((n) => n.kind !== "pick" || n.where !== where);
			return on && where && others.length < MAX_NOTES ? [...others, { id: this.nextId++, kind: "pick", where, text: "" }] : others;
		});
	}

	edit(id: number, text: string): void {
		this.change((notes) => notes.map((n) => (n.id === id && n.kind === "note" ? { ...n, text: noteLine(text) } : n)));
	}

	remove(id: number): void {
		this.change((notes) => notes.filter((n) => n.id !== id));
	}

	/** Has omp send them now. */
	send(): void {
		this.change((notes) => notes, true);
	}

	dispose(): void {
		clearInterval(this.timer);
		fs.rmSync(this.file, { force: true });
	}

	private change(how: (notes: Note[]) => Note[], send = false): void {
		// A message can have taken them since the last look; what it took must not go out again.
		if (this.notes.length && !fs.existsSync(this.file)) this.notes = [];
		this.notes = how(this.notes);
		this.refused = false;
		this.sendingSince = send && this.notes.length ? Date.now() : undefined;
		this.write();
		this.changed();
	}

	private write(): void {
		clearInterval(this.timer);
		if (!this.notes.length) {
			fs.rmSync(this.file, { force: true });
			return;
		}
		const content: NotesFile = { text: notesText(this.notes), ...(this.sendingSince === undefined ? {} : { send: true }) };
		fs.mkdirSync(path.dirname(this.file), { recursive: true });
		const part = `${this.file}.part`;
		fs.writeFileSync(part, JSON.stringify(content), { mode: 0o600 });
		fs.renameSync(part, this.file);
		this.timer = setInterval(() => this.look(), TAKEN_POLL_MS);
	}

	private look(): void {
		if (!fs.existsSync(this.file)) {
			clearInterval(this.timer);
			this.notes = [];
			this.sendingSince = undefined;
			this.changed();
		} else if (this.sendingSince !== undefined && Date.now() - this.sendingSince > SEND_WAIT_MS) {
			this.sendingSince = undefined;
			this.refused = true;
			this.write();
			this.changed();
		}
	}
}
