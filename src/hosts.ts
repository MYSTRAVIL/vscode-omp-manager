import * as vscode from "vscode";

/** How an omp session shows: in a VS Code terminal, or drawn by Tern's renderer in an editor tab. */
export type Renderer = "terminal" | "tern";

/** The renderer a launch asks for: its own, else the `omp.renderer` setting. The panel only holds terminals. */
export function wantedRenderer(opts: { renderer?: Renderer; location?: "editor" | "panel" }): Renderer {
	if (opts.renderer) return opts.renderer;
	if (opts.location === "panel") return "terminal";
	return vscode.workspace.getConfiguration("omp").get<string>("renderer") === "tern" ? "tern" : "terminal";
}

/** Where an omp session runs, whatever draws it. The tracker matches, restores and focuses sessions through this. */
export interface SessionHost {
	readonly renderer: Renderer;
	/** The process the host started, once it runs; undefined when none started. */
	readonly processId: Thenable<number | undefined>;
	/** Brings the session's tab to the front, taking focus unless `preserveFocus`. */
	show(preserveFocus?: boolean): void;
	/** Its tab shows on screen, so a notification about it would tell the user nothing new. */
	isInView(): boolean;
	/** It is the session the user last worked in. */
	isActive(): boolean;
	/** Closes its tab and ends what runs in it. */
	dispose(): void;
}

/** A session in a VS Code terminal. */
export class TerminalHost implements SessionHost {
	readonly renderer = "terminal";

	constructor(readonly terminal: vscode.Terminal) {}

	get processId(): Thenable<number | undefined> {
		return this.terminal.processId;
	}

	show(preserveFocus?: boolean): void {
		this.terminal.show(preserveFocus);
	}

	// `activeTerminal` outlives focus moving to a file, so a terminal tab must also be showing.
	// A panel terminal has no tab and counts as not in view.
	isInView(): boolean {
		return this.isActive() && vscode.window.tabGroups.all.some((g) => g.activeTab?.input instanceof vscode.TabInputTerminal);
	}

	isActive(): boolean {
		return vscode.window.activeTerminal === this.terminal;
	}

	dispose(): void {
		this.terminal.dispose();
	}
}
