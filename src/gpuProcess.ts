import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";

// VS Code draws all its windows in one graphics process. When the graphics driver resets, that process can
// keep the dead Direct3D device, and WebGPU then finds no adapter in any window until the process ends.
// VS Code starts a new one at once; windows, extension hosts and what they run go on. Chromium counts these
// ends: after about four in a short time it draws without the graphics card until VS Code restarts. So only
// the user's click does this, and never once Chromium has given up.

const run = promisify(execFile);

export interface ProcessInfo {
	pid: number;
	ppid: number;
	args: string;
}

/** The lines of `ps -o pid=,ppid=,args=`. */
export function parsePs(text: string): ProcessInfo[] {
	return [...text.matchAll(/^\s*(\d+)\s+(\d+)\s+(.*)$/gm)].map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] }));
}

/** The graphics process of the VS Code whose main process is `main`. On Linux a zygote can stand between them. */
export function findGpuProcess(list: ProcessInfo[], main: number): ProcessInfo | undefined {
	const parents = new Map(list.map((p) => [p.pid, p.ppid]));
	const below = (pid: number): boolean => {
		const seen = new Set<number>();
		for (let at = parents.get(pid); at !== undefined && !seen.has(at); at = parents.get(at)) {
			if (at === main) return true;
			seen.add(at);
		}
		return false;
	};
	// Only as the first switch, where Chromium puts it: an omp below VS Code can have the words in its prompt.
	return list.find((p) => /^(?:(?! --).)+ --type=gpu-process(?: |$)/.test(p.args) && below(p.pid));
}

/** Whether Chromium gave up on the graphics card for this run of VS Code. */
export const drawsWithoutGpu = (gpu: ProcessInfo): boolean => / --use-gl=disabled(?: |$)/.test(gpu.args);

/** Ends VS Code's graphics process, which VS Code replaces at once. Returns its pid; throws when that cannot help. */
export async function restartGpuProcess(): Promise<number> {
	// VS Code sets VSCODE_PID to its main process, which is also the extension host's parent on Windows.
	const main = Number(process.env.VSCODE_PID) || process.ppid;
	let list: string;
	if (process.platform === "win32") {
		const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		// In the form of `ps`; only VS Code's own child processes.
		const query = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${main}' | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine)" }`;
		list = (await run(shell, ["-NoProfile", "-NonInteractive", "-Command", query], { windowsHide: true, timeout: 20_000 })).stdout;
	} else {
		list = (await run("ps", ["-axo", "pid=,ppid=,args="], { maxBuffer: 1 << 26, timeout: 20_000 })).stdout;
	}
	const gpu = findGpuProcess(parsePs(list), main);
	if (!gpu) throw new Error("VS Code has no graphics process on this machine");
	if (drawsWithoutGpu(gpu)) throw new Error("after several failures VS Code stopped using the graphics card until it restarts");
	process.kill(gpu.pid, "SIGKILL");
	return gpu.pid;
}
