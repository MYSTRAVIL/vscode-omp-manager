// The terminal modes a program has set, read from its output. omp sets them once, when it starts. A Tern
// page that loads later (after a lost graphics device, or "Developer: Reload Webviews") never saw that and
// would send Shift+Enter as plain Enter, so the host sends it these modes again.

/** Modes that switch to the alternate screen, which has keyboard flags of its own. */
const ALTERNATE = new Set([47, 1047, 1049]);
/** Synchronized output: it holds drawing back until the program ends it, so it is never set again. */
const SYNCHRONIZED = 2026;

const SEQUENCE = /\x1b\[(?:\?([\d;]+)([hl])|([<=>])(\d*)(?:;(\d*))?u)/g;
/** A sequence of those that the end of a chunk cut off. */
const CUT_OFF = /^\x1b(?:\[(?:\?[\d;]{0,32}|[<=>][\d;]{0,16})?)?$/;

export class TerminalModes {
	private rest = "";
	/** Private modes (DECSET, DECRST) without the screen switches, by number. */
	private readonly modes = new Map<number, boolean>();
	/** The mode number that switched to the alternate screen, while it shows. */
	private alternate: number | undefined;
	/** The kitty keyboard flags of each screen: those it started with, then those pushed on top. */
	private readonly main = [0];
	private readonly other = [0];

	/** Reads the next chunk of output. Returns the modes it turned on or off, the last change of each. */
	track(chunk: string): ReadonlyMap<number, boolean> {
		const text = this.rest + chunk;
		const changed = new Map<number, boolean>();
		for (const [, numbers, onOff, op, first, second] of text.matchAll(SEQUENCE)) {
			if (op) {
				this.keyboard(op, first, second);
				continue;
			}
			const on = onOff === "h";
			for (const n of numbers.split(";").map(Number)) {
				changed.set(n, on);
				if (ALTERNATE.has(n)) this.alternate = on ? n : undefined;
				else if (n !== SYNCHRONIZED) this.modes.set(n, on);
			}
		}
		const tail = text.slice(Math.max(0, text.lastIndexOf("\x1b")));
		this.rest = CUT_OFF.test(tail) ? tail : "";
		return changed;
	}

	private keyboard(op: string, first: string, second: string | undefined): void {
		const flags = this.alternate === undefined ? this.main : this.other;
		const n = Number(first || 0);
		const top = flags.length - 1;
		if (op === ">") flags.push(n);
		else if (op === "<") flags.splice(Math.max(1, flags.length - (n || 1)));
		else if (second === "2") flags[top] |= n;
		else if (second === "3") flags[top] &= ~n;
		else flags[top] = n;
	}

	/** What brings a new terminal into these modes; empty when the program has set none. */
	replay(): string {
		const push = ([start, ...pushed]: number[]) => (start ? `\x1b[=${start};1u` : "") + pushed.map((n) => `\x1b[>${n}u`).join("");
		let out = push(this.main);
		if (this.alternate !== undefined) out += `\x1b[?${this.alternate}h${push(this.other)}`;
		for (const [n, on] of this.modes) out += `\x1b[?${n}${on ? "h" : "l"}`;
		return out;
	}
}
