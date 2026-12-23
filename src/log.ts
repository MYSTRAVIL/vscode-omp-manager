import * as vscode from "vscode";

/** The `OMP` output channel: launch timings, for diagnosing slow session starts, and failures. */
export const log = vscode.window.createOutputChannel("OMP", { log: true });
