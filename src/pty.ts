import * as path from "node:path";
import * as vscode from "vscode";

// Tern sessions run omp on a pseudoterminal this extension owns. VS Code ships node-pty for its own
// terminals, built for its runtime; loading that copy avoids shipping native modules per platform.
// It is not a public API, so a VS Code without it falls back to terminal sessions.

/** The part of node-pty's API this extension uses. */
export interface Pty {
	readonly pid: number;
	onData(listener: (data: string) => void): vscode.Disposable;
	onExit(listener: (e: { exitCode: number; signal?: number }) => void): vscode.Disposable;
	write(data: string): void;
	resize(cols: number, rows: number): void;
	kill(): void;
}

export interface PtyOptions {
	name: string;
	cols: number;
	rows: number;
	cwd?: string;
	env: Record<string, string>;
	/**
	 * Windows: run on the ConPTY VS Code ships (`conpty.dll`, `OpenConsole.exe`) instead of the
	 * system's. The system ConPTY of Windows 10 drops the APC strings that carry Tern's protocol.
	 */
	useConptyDll?: boolean;
}

interface NodePty {
	spawn(file: string, args: string[], options: PtyOptions): Pty;
}

let loaded: { pty?: NodePty; error?: string } | undefined;

/** VS Code's node-pty, or the reason it could not load. Loads once. */
export function loadPty(): { pty?: NodePty; error?: string } {
	if (loaded) return loaded;
	const errors: string[] = [];
	// Packaged builds keep it in node_modules.asar (its native parts unpacked beside it); builds from source in node_modules.
	for (const dir of ["node_modules.asar", "node_modules"]) {
		try {
			loaded = { pty: require(path.join(vscode.env.appRoot, dir, "node-pty")) as NodePty };
			return loaded;
		} catch (err) {
			errors.push(`${dir}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	loaded = { error: errors.join("; ") };
	return loaded;
}
