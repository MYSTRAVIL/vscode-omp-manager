import { execFile } from "node:child_process";
import { ompExecutable } from "./config";

/** Whether a running omp owns a session. `unknown`: omp could not tell, or could not be asked. */
export type LeaseState = "held" | "free" | "unknown";

/** What `omp session lease --json` output says about `ids` together. Throws on output that is not a lease report. */
export function readLease(stdout: string, ids: readonly string[]): LeaseState {
	const { held, unknown }: { held?: unknown; unknown?: unknown } = JSON.parse(stdout);
	if (!Array.isArray(held)) throw new Error("no held list");
	if (ids.some((id) => held.includes(id))) return "held";
	return Array.isArray(unknown) && ids.some((id) => unknown.includes(id)) ? "unknown" : "free";
}

/**
 * Whether a running omp anywhere owns any of sessions `ids`, asked without taking ownership
 * (`omp session lease`, omp 18.14.1+). Older ones cannot answer.
 */
export function leaseState(ids: readonly string[]): Promise<LeaseState> {
	if (!ids.length) return Promise.resolve("free");
	return new Promise((resolve) => {
		try {
			execFile(ompExecutable(), ["session", "lease", "--json", "--", ...ids], { timeout: 10_000, windowsHide: true }, (err, stdout) => {
				try {
					if (err) throw err;
					resolve(readLease(stdout, ids));
				} catch {
					resolve("unknown");
				}
			});
		} catch {
			// Some spawn errors throw instead of calling back: Node refuses a .cmd or .bat file with EINVAL.
			resolve("unknown");
		}
	});
}
