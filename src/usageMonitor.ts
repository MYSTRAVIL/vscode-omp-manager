import type { AccountView, Meter } from "@mystravil/omp-usage";
import * as vscode from "vscode";
import { clock, percentText, providerViews, refreshMinutes, showPace, stateText, type UsageService, verdictText, warnPercent } from "./usage";

/**
 * Usage outside the sidebar: a status bar item for the most-used limit, and a warning
 * when a limit reaches `omp.usage.warnPercent`. Refreshes in the background while
 * either is on; the sidebar keeps its own timer while visible.
 */
export class UsageMonitor implements vscode.Disposable {
	private readonly item = vscode.window.createStatusBarItem("omp.usage", vscode.StatusBarAlignment.Right);
	private readonly disposables: vscode.Disposable[] = [];
	private static readonly WARNED_KEY = "omp.usage.warned";
	private refreshTimer: NodeJS.Timeout | undefined;
	// The countdown in the item goes stale between refreshes.
	private tickTimer: NodeJS.Timeout | undefined;

	/** `state`: global memento, so a limit warned in one window is not warned again in the next. */
	constructor(
		private readonly usage: UsageService,
		private readonly state: vscode.Memento,
	) {
		this.item.name = "OMP Usage";
		this.item.command = "omp.main.focus";
		this.disposables.push(
			this.item,
			usage.onDidChange(() => this.update()),
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration("omp.usage")) this.reconfigure();
			}),
		);
		this.reconfigure();
	}

	private reconfigure(): void {
		clearInterval(this.refreshTimer);
		clearInterval(this.tickTimer);
		this.refreshTimer = this.tickTimer = undefined;
		const config = vscode.workspace.getConfiguration("omp.usage");
		const statusBar = config.get<boolean>("statusBar", false);
		if (statusBar || config.get<boolean>("notifyOnWarn", true)) {
			if (!this.usage.current) void this.usage.refresh();
			this.refreshTimer = setInterval(() => void this.usage.refresh(), refreshMinutes() * 60_000);
		}
		if (statusBar) this.tickTimer = setInterval(() => this.render(), 60_000);
		this.update();
	}

	private update(): void {
		this.render();
		this.warn();
	}

	private render(): void {
		const snapshot = this.usage.current;
		if (!vscode.workspace.getConfiguration("omp.usage").get<boolean>("statusBar", false)) {
			this.item.hide();
			return;
		}
		if (!snapshot) {
			this.item.text = "$(pulse) usage…";
			this.item.tooltip = "Fetching omp usage";
			this.item.backgroundColor = undefined;
			this.item.show();
			return;
		}
		const now = Date.now();
		const pace = showPace();
		const line = (name: string, limit: Meter & { label: string }, age: string | undefined, resets: string) => {
			const state = stateText(limit, age);
			const reset = state ?? (limit.stale || limit.resetsAt === undefined ? undefined : `${resets} ${clock(limit.resetsAt, now)}`);
			return `${name} ${limit.label}: ${[percentText(limit), verdictText(limit, pace), reset].filter(Boolean).join(", ")}`;
		};
		let worst: { account: AccountView; limit: Meter } | undefined;
		const lines: string[] = [];
		for (const p of providerViews(snapshot.facts, now)) {
			for (const { label, total, accounts } of p.limits) {
				if (accounts.length > 1) lines.push(line(`${p.name}, ${accounts.length} accounts`, { label, ...total }, undefined, "next reset"));
			}
			for (const account of p.accounts) {
				for (const limit of account.limits) {
					if (!limit.resetDue && (!worst || limit.percent > worst.limit.percent)) worst = { account, limit };
					lines.push(line(account.title, limit, account.age, "resets"));
				}
			}
		}
		if (snapshot.error) lines.push(`Last refresh failed: ${snapshot.error}`);
		if (!worst) {
			this.item.hide();
			return;
		}
		const { account, limit } = worst;
		const when = stateText(limit, account.age) ?? limit.resetsIn;
		this.item.text = `$(pulse) ${account.title} ${percentText(limit)}${when ? ` · ${when}` : ""}`;
		this.item.tooltip = lines.join("\n");
		this.item.backgroundColor =
			limit.tone === "full"
				? new vscode.ThemeColor("statusBarItem.errorBackground")
				: limit.tone === "warn"
					? new vscode.ThemeColor("statusBarItem.warningBackground")
					: undefined;
		this.item.show();
	}

	/**
	 * Once per limit per reset window, across windows and restarts. omp's reset time can drift
	 * between fetches, so a new window starts only once the warned one has passed. Two windows
	 * refreshing in the same moment can both warn; globalState does not sync that fast.
	 */
	private warn(): void {
		const snapshot = this.usage.current;
		if (!snapshot || !vscode.workspace.getConfiguration("omp.usage").get<boolean>("notifyOnWarn", true)) return;
		const threshold = warnPercent();
		const pace = showPace();
		const now = Date.now();
		// Account id + limit label -> reset time of the window already warned about; null when omp gave none.
		const warned = { ...this.state.get<Record<string, number | null>>(UsageMonitor.WARNED_KEY, {}) };
		let changed = false;
		for (const account of providerViews(snapshot.facts, now).flatMap((p) => p.accounts)) {
			for (const limit of account.limits) {
				// An old reading, or one from before the reset, says nothing about now.
				if (limit.percent < threshold || limit.stale || limit.resetDue) continue;
				const key = `${account.id}\n${limit.label}`;
				const until = warned[key];
				if (until === null || (until !== undefined && now < until)) continue;
				warned[key] = limit.resetsAt ?? null;
				changed = true;
				const verdict = verdictText(limit, pace);
				const reset = limit.resetsAt === undefined ? "" : ` (resets ${clock(limit.resetsAt, now)})`;
				void vscode.window.showWarningMessage(`${account.title} ${limit.label} limit at ${percentText(limit)}${verdict ? `, ${verdict}` : ""}${reset}`);
			}
		}
		if (!changed) return;
		for (const [key, until] of Object.entries(warned)) if (until !== null && until <= now) delete warned[key];
		void this.state.update(UsageMonitor.WARNED_KEY, warned);
	}

	dispose(): void {
		clearInterval(this.refreshTimer);
		clearInterval(this.tickTimer);
		for (const d of this.disposables) d.dispose();
	}
}
