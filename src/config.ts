import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

function setting(key: string): string {
	return vscode.workspace.getConfiguration("omp").get<string>(key)?.trim() ?? "";
}

function expandHome(p: string): string {
	return p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(os.homedir(), p.slice(1)) : p;
}

export function agentDir(): string {
	const configured = setting("agentDir") || process.env.PI_CODING_AGENT_DIR?.trim();
	return configured ? expandHome(configured) : path.join(os.homedir(), ".omp", "agent");
}

export function sessionsDir(): string {
	return path.join(agentDir(), "sessions");
}

/** Directory where the omp-side hook records which session each terminal runs. */
export function terminalMapDir(): string {
	return path.join(agentDir(), "vscode-terminals");
}

/** Resolves the omp executable against PATH so it can be the terminal's process. */
export function ompExecutable(): string {
	const configured = expandHome(setting("executable") || "omp");
	if (path.isAbsolute(configured) || configured.includes("/") || configured.includes("\\")) return configured;
	const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		if (!dir) continue;
		for (const ext of exts) {
			const candidate = path.join(dir, configured + ext.toLowerCase());
			try {
				if (fs.statSync(candidate).isFile()) return candidate;
			} catch {
				// not here
			}
		}
	}
	return configured;
}

// What VS Code strips from the environment of the processes it starts for the user
// (`sanitizeProcessEnvironment` in its main process bundle). The extension host runs with
// variables that make a launched Code.exe run as plain Node (`ELECTRON_RUN_AS_NODE`) or take this
// window's state for its own.
const HOST_ENV = [/^ELECTRON_.+$/, /^VSCODE_(?!(PORTABLE|SHELL_LOGIN|ENV_REPLACE|ENV_APPEND|ENV_PREPEND)).+$/, /^SNAP(|_.*)$/, /^GDK_PIXBUF_.+$/];

/** `env` without the variables that belong to the extension host. */
export function launcherEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([key]) => !HOST_ENV.some((pattern) => pattern.test(key))));
}

/**
 * `layers` over `base`, later layers winning. On Windows names match whatever their case and keep
 * the first spelling, as VS Code merges a terminal's environment: `PATH` replaces an inherited `Path`.
 */
export function mergeEnv(base: NodeJS.ProcessEnv, ...layers: Readonly<Record<string, string>>[]): Record<string, string> {
	const out: Record<string, string> = {};
	const names = new Map<string, string>();
	const key = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name);
	const set = (name: string, value: string) => {
		const known = names.get(key(name));
		if (known === undefined) names.set(key(name), name);
		out[known ?? name] = value;
	};
	for (const [name, value] of Object.entries(base)) if (value !== undefined) set(name, value);
	for (const layer of layers) for (const [name, value] of Object.entries(layer)) set(name, value);
	return out;
}

/** Case-insensitive on Windows, normalized separators. */
export function normPath(p: string): string {
	const resolved = path.resolve(p);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isWithin(child: string, parent: string): boolean {
	const c = normPath(child);
	const p = normPath(parent);
	return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}
