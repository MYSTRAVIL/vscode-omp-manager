import { execFile } from "node:child_process";
import { type AccountFact, carryOver, formatClock, type Meter, type ParseOptions, parseUsage, type ProviderView, type SavedReset, viewUsage } from "@mystravil/omp-usage";
import { readAccountExtras } from "@mystravil/omp-usage/node";
import * as vscode from "vscode";
import { agentDir, ompExecutable } from "./config";

// Every rule about usage (labels, order, rounding, thresholds, pace, stale readings) is in
// @mystravil/omp-usage, which omp-remote and the wallpaper use too. Here: running omp, and what the
// sidebar draws of the package's view.

export interface UsageSnapshot {
	facts: AccountFact[];
	/** When omp last answered. */
	fetchedAt: number;
	error?: string;
	/** There is no omp to ask. */
	missing?: boolean;
}

export function refreshMinutes(): number {
	const raw = vscode.workspace.getConfiguration("omp.usage").get<number>("refreshMinutes", 5);
	return Math.max(1, raw);
}

export function warnPercent(): number {
	const raw = vscode.workspace.getConfiguration("omp.usage").get<number>("warnPercent", 80);
	return Math.max(1, Math.min(100, raw));
}

export function showPace(): boolean {
	return vscode.workspace.getConfiguration("omp.usage").get<boolean>("showPace", true);
}

/** The providers `omp.usage.providers` lets through that have a reading. */
export function providerViews(facts: readonly AccountFact[], now: number): ProviderView[] {
	const allowed = vscode.workspace.getConfiguration("omp.usage").get<string[]>("providers", []);
	const shown = allowed.length ? facts.filter((f) => allowed.includes(f.provider)) : facts;
	return viewUsage(shown, now, { warnPercent: warnPercent() }).filter((p) => p.limits.length);
}

/** The local time `at`, in VS Code's language as the webview would format it. */
export function clock(at: number, now: number): string {
	return formatClock(at, now, vscode.env.language);
}

/**
 * The pace to print, or what matters more: when the limit runs out, or that it is used up.
 * Without pace, only those two.
 */
export function verdictText(meter: Meter, pace: boolean): string | undefined {
	const verdict = meter.verdict;
	const problem = verdict?.kind === "runsOut" || verdict?.kind === "usedUp";
	if (!pace) return problem ? verdict.text : undefined;
	// "over pace" is what the package says when it cannot tell the time a limit runs out.
	return problem && verdict.text !== "over pace" ? verdict.text : meter.pace;
}

/** The distance from an even pace in points, such as "−20" for 20 under it. A used up limit has none to print. */
function pacePoints(meter: Meter): string | undefined {
	if (meter.pace === undefined || meter.elapsed === undefined || meter.verdict?.kind === "usedUp") return undefined;
	// Rounded as the package rounds the pace.
	const under = Math.round((meter.elapsed - meter.used) * 100);
	return under > 0 ? `−${under}` : under < 0 ? `+${-under}` : "0";
}

/** The percent to print: a reading from before its reset says nothing about now. */
export function percentText(meter: Meter): string {
	return meter.resetDue ? "–" : `${meter.percent}%`;
}

/** What stands in place of the reset times when they or the reading are out of date. */
export function stateText(meter: Meter, age: string | undefined): string | undefined {
	return meter.resetDue ? meter.resetsIn : age && `${age} old`;
}

// ---- What the sidebar draws: final texts, so its script holds no rules ----

/** One bar with its texts. */
export interface DrawnMeter {
	/** Width of the fill in percent. */
	used: number;
	percent: string;
	tone: Meter["tone"];
	/** An old reading. */
	dim: boolean;
	/** Place of the even-pace mark in percent. */
	elapsed?: number;
	tip?: string;
	countdown?: string;
	clock?: string;
	/** "40m old" or "reset due", instead of the countdown and the clock. */
	state?: string;
}

export interface DrawnRow extends DrawnMeter {
	account: string;
	inUse: boolean;
	/** Points from an even pace, such as "−20". */
	pace?: string;
	runsOut: boolean;
}

export interface DrawnLimit extends DrawnMeter {
	/** Fold state key. A limit without one does not fold. */
	key?: string;
	label: string;
	/** Whose limit it is, when the heading does not say. */
	account?: string;
	/** The pace, or when the limit runs out. */
	note?: string;
	/** What stands there when the limit is folded: the note, else the state whose line is hidden. */
	foldedNote?: string;
	/** A saved reset would help here. */
	canReset: boolean;
	rows: DrawnRow[];
}

export interface DrawnReset {
	account?: string;
	/** Only above 1. */
	count?: number;
	clears?: string;
	expires?: string;
	soon: boolean;
}

/** A collapsible heading and what is under it. */
export interface UsageGroup {
	/** Collapse state key. */
	key: string;
	name: string;
	inUse: boolean;
	/** The highest percent under it. */
	top: string;
	limits: DrawnLimit[];
	resets: DrawnReset[];
}

export interface DrawOptions {
	/** `omp.usage.layout`. */
	layout: string;
	showPace: boolean;
	/** `omp.usage.resetDisplay`. */
	resetDisplay: string;
}

function topPercent(meters: readonly Meter[]): string {
	const top = meters.filter((m) => !m.resetDue).sort((a, b) => b.percent - a.percent)[0];
	return top ? percentText(top) : "–";
}

export function usageGroups(views: readonly ProviderView[], now: number, options: DrawOptions): UsageGroup[] {
	/** `lead`: what the countdown says before the span, such as "Resets in ". */
	const draw = (m: Meter, age: string | undefined, lead: string): DrawnMeter => {
		const current = !m.stale && !m.resetDue;
		return {
			used: m.used * 100,
			percent: percentText(m),
			tone: m.tone,
			dim: m.stale,
			elapsed: options.showPace && m.elapsed !== undefined ? m.elapsed * 100 : undefined,
			countdown: current && m.resetsIn && options.resetDisplay !== "time" ? lead + m.resetsIn : undefined,
			clock: current && m.resetsAt !== undefined && options.resetDisplay !== "countdown" ? clock(m.resetsAt, now) : undefined,
			state: stateText(m, age),
		};
	};
	const pace = (m: Meter) => (options.showPace ? m.pace : undefined);
	const canReset = (m: Meter) => m.canReset && m.tone !== "normal";
	const reset = (r: SavedReset, account: string | undefined): DrawnReset => ({
		account,
		count: r.count > 1 ? r.count : undefined,
		clears: r.clears,
		expires: r.expiresAt === undefined ? undefined : clock(r.expiresAt, now),
		soon: r.soon,
	});

	if (options.layout !== "accounts") {
		return views.map((p) => ({
			key: p.provider,
			name: p.name,
			inUse: false,
			top: topPercent(p.limits.flatMap((l) => [l.total, ...l.accounts])),
			limits: p.limits.map(({ label, total, accounts }) => {
				const only = accounts.length === 1 ? accounts[0] : undefined;
				return {
					...draw(total, total.age, "Resets in "),
					// The rows say when each account resets.
					...(only ? {} : { countdown: undefined, clock: undefined, state: undefined }),
					key: `${p.provider}:${label}`,
					label,
					account: only && p.accounts.length > 1 ? only.account : undefined,
					note: verdictText(total, options.showPace),
					foldedNote: verdictText(total, options.showPace) ?? stateText(total, total.age),
					tip: pace(total),
					canReset: canReset(total),
					rows: only
						? []
						: accounts.map((a) => ({
								...draw(a, a.age, ""),
								tip: pace(a),
								account: a.account,
								inUse: a.inUse,
								pace: options.showPace ? pacePoints(a) : undefined,
								runsOut: a.verdict?.kind === "runsOut",
							})),
				};
			}),
			resets: p.savedResets.map((r) => reset(r, r.account)),
		}));
	}

	return views.flatMap((p): UsageGroup[] => {
		const accounts = p.accounts.filter((a) => a.limits.length);
		const shared = p.limits.filter((l) => l.accounts.length > 1);
		const limit = (m: Meter, label: string, age: string | undefined, lead: string): DrawnLimit => ({
			...draw(m, age, lead),
			label,
			note: pace(m),
			canReset: canReset(m),
			rows: [],
		});
		const own = accounts.map((a) => ({
			key: a.id,
			name: a.title,
			inUse: a.inUse,
			top: topPercent(a.limits),
			limits: a.limits.map((l) => limit(l, l.label, a.age, "Resets in ")),
			resets: p.savedResets.filter((r) => r.accountId === a.id).map((r) => reset(r, undefined)),
		}));
		if (!shared.length) return own;
		const pool: UsageGroup = {
			key: `pool:${p.provider}`,
			name: `${p.name}, ${accounts.length} accounts`,
			inUse: false,
			top: topPercent(shared.map((l) => l.total)),
			limits: shared.map(({ label, total, accounts: members }) =>
				limit(total, members.length < accounts.length ? `${label} (${members.length} accounts)` : label, total.age, "Next reset in "),
			),
			resets: [],
		};
		return [pool, ...own];
	});
}

// ---- Running omp ----

function runOmp(): Promise<string> {
	return new Promise((resolve, reject) => {
		// Some spawn errors throw instead of calling back, which rejects too: Node refuses a .cmd or .bat file with EINVAL.
		execFile(ompExecutable(), ["usage", "--json"], { timeout: 60_000, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
	});
}

/** The accounts in omp's output. A name from `omp.usage.accountNames` wins over the names file, whichever identity each goes by. */
function readAccounts(stdout: string): AccountFact[] {
	const extras = readAccountExtras(agentDir());
	const names = vscode.workspace.getConfiguration("omp.usage").get<NonNullable<ParseOptions["names"]>>("accountNames", {});
	const fromFile = parseUsage(stdout, extras);
	return parseUsage(stdout, { names, sizes: extras.sizes }).map((account, i) => (account.name ? account : fromFile[i]));
}

export class UsageService implements vscode.Disposable {
	private snapshot: UsageSnapshot | undefined;
	// The last good `omp usage --json`, read again when account names change.
	private stdout: string | undefined;
	private inflight: Promise<void> | undefined;
	private readonly changed = new vscode.EventEmitter<UsageSnapshot>();
	readonly onDidChange = this.changed.event;
	private readonly configListener = vscode.workspace.onDidChangeConfiguration((e) => {
		if (!e.affectsConfiguration("omp.usage.accountNames") || !this.snapshot || this.stdout === undefined) return;
		this.publish({ ...this.snapshot, facts: carryOver(this.snapshot.facts, readAccounts(this.stdout)) });
	});

	constructor(private readonly run: () => Promise<string> = runOmp) {}

	get current(): UsageSnapshot | undefined {
		return this.snapshot;
	}

	refresh(): Promise<void> {
		this.inflight ??= this.fetch().then((next) => {
			this.inflight = undefined;
			this.publish(next);
		});
		return this.inflight;
	}

	private async fetch(): Promise<UsageSnapshot> {
		try {
			const stdout = await this.run();
			const facts = carryOver(this.snapshot?.facts ?? [], readAccounts(stdout));
			this.stdout = stdout;
			return { facts, fetchedAt: Date.now() };
		} catch (e) {
			const missing = e instanceof Error && "code" in e && e.code === "ENOENT";
			return {
				facts: this.snapshot?.facts ?? [],
				fetchedAt: this.snapshot?.fetchedAt ?? 0,
				error: missing ? "omp was not found. Install it or set omp.executable." : e instanceof Error ? e.message.split("\n")[0] : String(e),
				...(missing ? { missing } : {}),
			};
		}
	}

	private publish(next: UsageSnapshot): void {
		this.snapshot = next;
		this.changed.fire(next);
	}

	dispose(): void {
		this.configListener.dispose();
		this.changed.dispose();
	}
}
