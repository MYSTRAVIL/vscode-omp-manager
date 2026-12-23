import { execFile } from "node:child_process";
import * as vscode from "vscode";
import { ompExecutable } from "./config";

export interface UsageLimit {
	label: string;
	usedPercent: number;
	resetsAt?: number;
	/** Window length; with `resetsAt` it gives the window start for pacing. */
	windowMs?: number;
	status: string;
}

export interface UsageProvider {
	id: string;
	/** One account, stable across refreshes: collapse and warning state follow it. */
	key: string;
	/** Heading, such as "Claude Max 20x": the provider, then the account's name or plan. */
	name: string;
	limits: UsageLimit[];
}

/** A limit that two or more accounts of one provider report, taken together. */
export interface PoolLimit {
	label: string;
	/** Mean of the accounts' used percent: the share of their combined quota gone. */
	usedPercent: number;
	/** The soonest reset among the accounts. */
	resetsAt?: number;
	/** Every account has used this limit up. */
	full: boolean;
	/** One per account. */
	members: UsageLimit[];
}

/** The accounts of one provider together. */
export interface UsagePool {
	/** Collapse state key. */
	key: string;
	id: string;
	/** Such as "Claude, 2 accounts". */
	name: string;
	accounts: number;
	limits: PoolLimit[];
}

export interface UsageSnapshot {
	providers: UsageProvider[];
	fetchedAt: number;
	error?: string;
	/** There is no omp to ask. */
	missing?: boolean;
}

const PROVIDER_NAMES: Record<string, string> = {
	anthropic: "Claude",
	"openai-codex": "Codex",
	openai: "OpenAI",
	"google-gemini-cli": "Gemini",
	stencil: "omp pass",
};

export function visibleProviders(providers: UsageProvider[]): UsageProvider[] {
	const config = vscode.workspace.getConfiguration("omp.usage");
	const allowed = config.get<string[]>("providers", []);
	if (!allowed.length) return providers;
	return providers.filter((p) => allowed.includes(p.id));
}

export function warnPercent(): number {
	const raw = vscode.workspace.getConfiguration("omp.usage").get<number>("warnPercent", 80);
	return Math.max(1, Math.min(100, raw));
}

export function refreshMinutes(): number {
	const raw = vscode.workspace.getConfiguration("omp.usage").get<number>("refreshMinutes", 5);
	return Math.max(1, raw);
}

export function showPace(): boolean {
	return vscode.workspace.getConfiguration("omp.usage").get<boolean>("showPace", true);
}

/** Percent of the limit's window gone, 0-100; undefined without a window. Matches the sidebar. */
function elapsedPercent(limit: UsageLimit, now: number): number | undefined {
	if (!limit.resetsAt || !limit.windowMs) return undefined;
	return Math.min(Math.max((now - (limit.resetsAt - limit.windowMs)) / limit.windowMs, 0), 1) * 100;
}

/**
 * Percentage points under (positive) or over (negative) an even pace through the limit's window:
 * the elapsed share of the window minus the used share. Undefined without a window. Matches the sidebar.
 */
export function paceHeadroom(limit: UsageLimit, now: number): number | undefined {
	const elapsed = elapsedPercent(limit, now);
	return elapsed === undefined ? undefined : Math.round(elapsed - limit.usedPercent);
}

/**
 * Pace of a pooled limit: the mean of the accounts' elapsed shares minus the pool's used share.
 * Undefined unless every account has a window. Matches the sidebar.
 */
export function poolHeadroom(limit: PoolLimit, now: number): number | undefined {
	let elapsed = 0;
	for (const m of limit.members) {
		const e = elapsedPercent(m, now);
		if (e === undefined) return undefined;
		elapsed += e;
	}
	return Math.round(elapsed / limit.members.length - limit.usedPercent);
}

/**
 * One pool per provider with two or more accounts, over the limits (by label) that two or more of
 * them report. However omp spreads work across the accounts (by default, or by account policies),
 * the pool's pace tells whether the accounts together last their windows.
 */
export function usagePools(providers: UsageProvider[]): UsagePool[] {
	const pools: UsagePool[] = [];
	for (const p of providers) {
		const accounts = providers.filter((o) => o.id === p.id);
		if (accounts.length < 2 || accounts[0] !== p) continue;
		const byLabel = new Map<string, UsageLimit[]>();
		for (const a of accounts) {
			for (const l of a.limits) {
				const members = byLabel.get(l.label);
				if (members) members.push(l);
				else byLabel.set(l.label, [l]);
			}
		}
		const limits: PoolLimit[] = [];
		for (const [label, members] of byLabel) {
			if (members.length < 2) continue;
			const resets = members.flatMap((m) => (m.resetsAt ? [m.resetsAt] : []));
			limits.push({
				label,
				usedPercent: Math.round(members.reduce((sum, m) => sum + m.usedPercent, 0) / members.length),
				resetsAt: resets.length ? Math.min(...resets) : undefined,
				full: members.every((m) => m.usedPercent >= 100 || m.status === "exhausted"),
				members,
			});
		}
		if (!limits.length) continue;
		const name = `${PROVIDER_NAMES[p.id] ?? p.id}, ${accounts.length} accounts`;
		pools.push({ key: `pool:${p.id}`, id: p.id, name, accounts: accounts.length, limits });
	}
	return pools;
}

/** Countdown in the two largest units, zero units dropped: "4d 5h", "4h", "12m". Matches the sidebar. */
export function formatCountdown(ms: number): string {
	const m = Math.max(1, Math.ceil(ms / 60_000));
	const d = Math.floor(m / 1440);
	const h = Math.floor((m % 1440) / 60);
	const min = m % 60;
	if (d) return h ? `${d}d ${h}h` : `${d}d`;
	if (h) return min ? `${h}h ${min}m` : `${h}h`;
	return `${min}m`;
}

/** `omp.usage.accountNames` with lowercased keys, so an email matches in any case. */
function accountNames(): Record<string, string> {
	const raw = vscode.workspace.getConfiguration("omp.usage").get<Record<string, unknown>>("accountNames", {});
	const names: Record<string, string> = {};
	for (const [account, name] of Object.entries(raw)) {
		if (typeof name === "string" && name.trim()) names[account.trim().toLowerCase()] = name.trim();
	}
	return names;
}

// Subset of `omp usage --json`. The email and account id only name and key an account.
interface RawReport {
	provider?: string;
	metadata?: { subscriptionPlan?: unknown; email?: unknown; accountId?: unknown; credentialId?: unknown };
	limits?: Array<{
		label?: string;
		window?: { label?: string; resetsAt?: number; durationMs?: number };
		amount?: { usedFraction?: number; used?: number; limit?: number };
		status?: string;
	}>;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** `value` without a leading provider name: "Claude 5 Hour" under "Claude" reads "5 Hour", the name alone "". */
function afterName(value: string, name: string): string {
	return value === name ? "" : value.startsWith(`${name} `) ? value.slice(name.length + 1) : value;
}

/**
 * `names`: account email or id (lowercased) -> name, from `omp.usage.accountNames`. A named account
 * heads its meters with that name, others with their plan (omp 19+, "Max 20x").
 */
export function parseUsage(stdout: string, names: Readonly<Record<string, string>> = {}): UsageProvider[] {
	const raw: { reports?: RawReport[] } = JSON.parse(stdout);
	const providers: UsageProvider[] = [];
	// Per entry of `providers`: the email's name of an account without a name of its own.
	const emailNames: Array<string | undefined> = [];
	for (const [i, report] of (raw.reports ?? []).entries()) {
		const id = report.provider ?? "unknown";
		const base = PROVIDER_NAMES[id] ?? id;
		const meta = report.metadata ?? {};
		const email = text(meta.email);
		const accountId = text(meta.accountId);
		const named = (email && names[email.toLowerCase()]) || (accountId && names[accountId.toLowerCase()]) || undefined;
		// omp pass names its plan "omp pass Pro": the heading reads "omp pass Pro", not "omp pass omp pass Pro".
		const qualifier = named ?? (afterName(text(meta.subscriptionPlan) ?? "", base) || undefined);
		const rawLimits = report.limits ?? [];
		const labels = rawLimits.map((l) => afterName(l.label ?? l.window?.label ?? "Limit", base));
		const limits: UsageLimit[] = [];
		for (const [j, l] of rawLimits.entries()) {
			const a = l.amount ?? {};
			const fraction =
				typeof a.usedFraction === "number"
					? a.usedFraction
					: typeof a.used === "number" && a.limit
						? a.used / a.limit
						: 0;
			// omp pass labels both its limits "omp pass": the window ("5 Hour", "Weekly") tells them apart.
			// The warn-once state and pools go by label, so each window needs its own.
			let label = labels[j];
			if (!label || labels.indexOf(label) !== labels.lastIndexOf(label)) label = l.window?.label ?? (label || base);
			limits.push({
				label,
				usedPercent: Math.round(Math.min(Math.max(fraction, 0), 1) * 100),
				resetsAt: l.window?.resetsAt,
				windowMs: l.window?.durationMs,
				status: l.status ?? "ok",
			});
		}
		if (!limits.length) continue;
		const credential = typeof meta.credentialId === "number" ? String(meta.credentialId) : undefined;
		providers.push({
			id,
			key: `${id}:${accountId ?? email ?? credential ?? i}`,
			name: qualifier ? `${base} ${qualifier}` : base,
			limits,
		});
		emailNames.push(named ? undefined : email?.split("@")[0]);
	}
	// Two unnamed accounts that read alike, such as two on one plan, go by the email's name.
	return providers.map((p, i) => {
		const emailName = emailNames[i];
		if (!emailName || !providers.some((o) => o !== p && o.name === p.name)) return p;
		return { ...p, name: `${PROVIDER_NAMES[p.id] ?? p.id} ${emailName}` };
	});
}

export class UsageService implements vscode.Disposable {
	private snapshot: UsageSnapshot | undefined;
	// The last good `omp usage --json`, parsed again when account names change.
	private stdout: string | undefined;
	private inflight: Promise<void> | undefined;
	private readonly changed = new vscode.EventEmitter<UsageSnapshot>();
	readonly onDidChange = this.changed.event;
	private readonly configListener = vscode.workspace.onDidChangeConfiguration((e) => {
		if (!e.affectsConfiguration("omp.usage.accountNames") || !this.snapshot || this.stdout === undefined) return;
		this.snapshot = { ...this.snapshot, providers: parseUsage(this.stdout, accountNames()) };
		this.changed.fire(this.snapshot);
	});

	get current(): UsageSnapshot | undefined {
		return this.snapshot;
	}

	refresh(): Promise<void> {
		// The handler runs after this assignment, so it can clear `inflight` even when the fetch fails at once.
		this.inflight ??= this.fetch().then((next) => {
			this.snapshot = next;
			this.inflight = undefined;
			this.changed.fire(next);
		});
		return this.inflight;
	}

	private fetch(): Promise<UsageSnapshot> {
		return new Promise((resolve) => {
			const done = (err: Error | null, stdout: string) => {
				try {
					if (err) throw err;
					const providers = parseUsage(stdout, accountNames());
					this.stdout = stdout;
					resolve({ providers, fetchedAt: Date.now() });
				} catch (e) {
					const missing = e instanceof Error && "code" in e && e.code === "ENOENT";
					resolve({
						providers: this.snapshot?.providers ?? [],
						fetchedAt: this.snapshot?.fetchedAt ?? 0,
						error: missing ? "omp was not found. Install it or set omp.executable." : e instanceof Error ? e.message.split("\n")[0] : String(e),
						...(missing ? { missing } : {}),
					});
				}
			};
			try {
				execFile(ompExecutable(), ["usage", "--json"], { timeout: 60_000, windowsHide: true }, done);
			} catch (err) {
				// Some spawn errors throw instead of calling back: Node refuses a .cmd or .bat file with EINVAL.
				done(err instanceof Error ? err : new Error(String(err)), "");
			}
		});
	}

	dispose(): void {
		this.configListener.dispose();
		this.changed.dispose();
	}
}
