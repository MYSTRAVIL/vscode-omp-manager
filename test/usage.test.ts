import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import * as vscode from "vscode";
import {
	paceHeadroom,
	parseUsage,
	poolHeadroom,
	type UsageProvider,
	UsageService,
	type UsageSnapshot,
	usagePools,
} from "../src/usage";
import { UsageMonitor } from "../src/usageMonitor";

/**
 * An omp pass account's report in the shape omp 19.8.6 gives it (`packages/ai/src/usage/stencil.ts`
 * `parseStencilUsageBody`, plan name from its tests): both limits are labelled "omp pass".
 */
function stencilReport(account: string, used5h: number, usedWeekly: number, now = 1_900_000_000_000) {
	const limit = (id: string, label: string, durationMs: number, used: number, resetsAt: number) => ({
		id: `stencil:${id}`,
		label: "omp pass",
		scope: { provider: "stencil", windowId: id, shared: true },
		window: { id, label, durationMs, resetsAt },
		amount: { used: used * 100, limit: 100, remaining: 100 - used * 100, usedFraction: used, remainingFraction: 1 - used, unit: "percent" },
		status: used >= 0.9 ? "warning" : "ok",
	});
	return {
		provider: "stencil",
		fetchedAt: now,
		limits: [limit("5h", "5 Hour", 18_000_000, used5h, now + 3_600_000), limit("7d", "Weekly", 604_800_000, usedWeekly, now + 259_200_000)],
		metadata: {
			endpoint: "https://api.stencil.so/v1/usage",
			pollAfterMs: 15_000,
			workspaceId: "wrk_test",
			subscriptionPlan: "omp pass Pro",
			planStatus: "active",
			accountId: account,
			email: `${account}@example.com`,
		},
	};
}

test("reads used fraction, reset time, and status per limit, grouped by provider", () => {
	const providers = parseUsage(
		JSON.stringify({
			reports: [
				{
					provider: "anthropic",
					limits: [
						{ label: "Claude 5 Hour", window: { resetsAt: 1700000000000, durationMs: 18000000 }, amount: { usedFraction: 0.624 }, status: "ok" },
						{ window: { label: "Weekly" }, amount: { used: 30, limit: 40 } },
					],
				},
				{ provider: "some-new-provider", limits: [{ label: "Daily", amount: { usedFraction: 0.1 } }] },
			],
		}),
	);
	assert.deepEqual(providers, [
		{
			id: "anthropic",
			key: "anthropic:0",
			name: "Claude",
			limits: [
				// The provider name prefix is dropped under its own heading.
				{ label: "5 Hour", usedPercent: 62, resetsAt: 1700000000000, windowMs: 18000000, status: "ok" },
				{ label: "Weekly", usedPercent: 75, resetsAt: undefined, windowMs: undefined, status: "ok" },
			],
		},
		{
			id: "some-new-provider",
			key: "some-new-provider:1",
			name: "some-new-provider",
			limits: [{ label: "Daily", usedPercent: 10, resetsAt: undefined, windowMs: undefined, status: "ok" }],
		},
	]);
});

test("heads a Claude account with its plan from omp 19's report metadata", () => {
	// Shape of a real `omp usage --json --redact` report on omp 19.0.1.
	const report = {
		provider: "anthropic",
		metadata: { email: "my*", credentialId: 7, subscriptionPlan: "Max 20x" },
		limits: [
			{
				id: "anthropic:7d",
				label: "Claude 7 Day",
				window: { id: "7d", label: "7 Day", durationMs: 604800000, resetsAt: 1795161600000 },
				amount: { used: 96, limit: 100, usedFraction: 0.96, unit: "percent" },
				status: "warning",
			},
		],
	};
	const [withPlan, blankPlan, noMetadata] = parseUsage(
		JSON.stringify({
			reports: [report, { ...report, metadata: { subscriptionPlan: " " } }, { provider: "anthropic", limits: report.limits }],
		}),
	);
	assert.equal(withPlan.name, "Claude Max 20x");
	assert.deepEqual(withPlan.limits[0], { label: "7 Day", usedPercent: 96, resetsAt: 1795161600000, windowMs: 604800000, status: "warning" });
	assert.equal(blankPlan.name, "Claude");
	assert.equal(noMetadata.name, "Claude");
	assert.equal(noMetadata.limits[0].label, "7 Day");
});

test("tells two accounts on one plan apart: own key, then a name from settings or the email's", () => {
	// Metadata of two real `omp usage --json` reports on omp 19.4.6, emails replaced.
	const account = (accountId: string, email: string, credentialId: number) => ({
		provider: "anthropic",
		metadata: { accountId, email, orgId: "org", subscriptionPlan: "Max 20x", credentialId },
		limits: [{ label: "Claude 7 Day", window: { durationMs: 604800000, resetsAt: 1795161600000 }, amount: { usedFraction: 0.44 } }],
	});
	const stdout = JSON.stringify({ reports: [account("id-a", "Alice@example.com", 7), account("id-b", "bob@example.org", 8)] });
	const heads = (names?: Record<string, string>) => parseUsage(stdout, names).map((p) => [p.key, p.name]);
	assert.deepEqual(heads(), [
		["anthropic:id-a", "Claude Alice"],
		["anthropic:id-b", "Claude bob"],
	]);
	// The email matches in any case; the other account no longer reads alike, so it keeps its plan.
	assert.deepEqual(heads({ "alice@example.com": "first" }), [
		["anthropic:id-a", "Claude first"],
		["anthropic:id-b", "Claude Max 20x"],
	]);
	assert.deepEqual(heads({ "alice@example.com": "first", "id-b": "second" }), [
		["anthropic:id-a", "Claude first"],
		["anthropic:id-b", "Claude second"],
	]);
});

test("an omp pass account reads 'omp pass Pro' and labels its two limits by window", () => {
	const [p] = parseUsage(JSON.stringify({ reports: [stencilReport("acct-a", 0.42, 0.93)] }));
	assert.deepEqual(p, {
		id: "stencil",
		key: "stencil:acct-a",
		name: "omp pass Pro",
		limits: [
			{ label: "5 Hour", usedPercent: 42, resetsAt: 1_900_003_600_000, windowMs: 18_000_000, status: "ok" },
			{ label: "Weekly", usedPercent: 93, resetsAt: 1_900_259_200_000, windowMs: 604_800_000, status: "warning" },
		],
	});
	// A report with one of the two limits still names its window.
	const one = stencilReport("acct-a", 0.42, 0.93);
	one.limits = one.limits.slice(1);
	assert.deepEqual(parseUsage(JSON.stringify({ reports: [one] }))[0].limits.map((l) => l.label), ["Weekly"]);
	// Two omp pass accounts pool per window.
	const pools = usagePools(parseUsage(JSON.stringify({ reports: [stencilReport("acct-a", 0.4, 0.9), stencilReport("acct-b", 0.2, 0.5)] })));
	assert.deepEqual(
		pools.map((pool) => [pool.name, pool.limits.map((l) => [l.label, l.usedPercent])]),
		[["omp pass, 2 accounts", [["5 Hour", 30], ["Weekly", 70]]]],
	);
});

test("clamps percentages to 0-100 and survives a zero limit", () => {
	const [p] = parseUsage(
		JSON.stringify({
			reports: [
				{
					provider: "openai-codex",
					limits: [
						{ label: "Over", amount: { usedFraction: 1.7 }, status: "exhausted" },
						{ label: "Under", amount: { usedFraction: -0.2 } },
						{ label: "Zero", amount: { used: 5, limit: 0 } },
					],
				},
			],
		}),
	);
	assert.deepEqual(
		p.limits.map((l) => [l.label, l.usedPercent, l.status]),
		[
			["Over", 100, "exhausted"],
			["Under", 0, "ok"],
			["Zero", 0, "ok"],
		],
	);
});

test("drops providers that report no limits", () => {
	assert.deepEqual(parseUsage(JSON.stringify({ reports: [{ provider: "anthropic", limits: [] }, { provider: "openai" }] })), []);
});

test("pace headroom is the elapsed share of the window minus the used share", () => {
	const week = 7 * 86_400_000;
	const limit = { label: "7 Day", usedPercent: 40, resetsAt: 10 * week, windowMs: week, status: "ok" };
	// Half the window gone: 50% elapsed, 40% used.
	assert.equal(paceHeadroom(limit, 9.5 * week), 10);
	assert.equal(paceHeadroom({ ...limit, usedPercent: 70 }, 9.5 * week), -20);
	// Elapsed clamps to the window, so a stale reset time does not run past 100%.
	assert.equal(paceHeadroom(limit, 11 * week), 60);
	assert.equal(paceHeadroom({ ...limit, windowMs: undefined }, 9.5 * week), undefined);
});

test("throws on output that is not JSON, so the caller can show the error", () => {
	assert.throws(() => parseUsage("error: not logged in"));
});

test("a refresh that cannot start omp shows the error, and the next refresh tries again", { skip: process.platform !== "win32" }, async () => {
	// Node refuses to spawn a .cmd file and throws instead of calling back.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-usage-"));
	const { PATH: pathVar, PATHEXT: pathExt } = process.env;
	fs.writeFileSync(path.join(dir, "omp.cmd"), "@echo {}\r\n");
	process.env.PATH = dir;
	process.env.PATHEXT = ".CMD";
	const usage = new UsageService();
	const seen: UsageSnapshot[] = [];
	usage.onDidChange((s) => seen.push(s));
	try {
		await usage.refresh();
		await usage.refresh();
		assert.equal(seen.length, 2);
		assert.match(seen[0].error ?? "", /EINVAL/);
	} finally {
		usage.dispose();
		process.env.PATH = pathVar;
		process.env.PATHEXT = pathExt;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("without an omp to run, the usage view says so instead of showing the spawn error", async () => {
	const pathVar = process.env.PATH;
	process.env.PATH = "";
	const usage = new UsageService();
	try {
		await usage.refresh();
		assert.equal(usage.current?.error, "omp was not found. Install it or set omp.executable.");
		assert.equal(usage.current?.missing, true);
	} finally {
		usage.dispose();
		process.env.PATH = pathVar;
	}
});

test("pools the limits that two or more accounts of one provider share", () => {
	const week = 7 * 86_400_000;
	const limit = (label: string, usedPercent: number, resetsAt: number, status = "ok") => ({ label, usedPercent, resetsAt, windowMs: week, status });
	const providers: UsageProvider[] = [
		{ id: "anthropic", key: "anthropic:a", name: "Claude first", limits: [limit("7 Day", 44, 15 * week), limit("5 Hour", 10, 15 * week)] },
		{ id: "openai-codex", key: "openai-codex:c", name: "Codex", limits: [limit("7 Day", 90, 15 * week)] },
		{ id: "anthropic", key: "anthropic:b", name: "Claude second", limits: [limit("7 Day", 100, 10 * week, "exhausted")] },
	];
	const pools = usagePools(providers);
	// One pool, for the provider with two accounts; "5 Hour" only one account reports stays out.
	assert.deepEqual(
		pools.map((p) => [p.key, p.name, p.accounts, p.limits.map((l) => [l.label, l.usedPercent, l.resetsAt, l.full, l.members.length])]),
		[["pool:anthropic", "Claude, 2 accounts", 2, [["7 Day", 72, 10 * week, false, 2]]]],
	);
	// Both accounts used up: the pool is full.
	providers[0].limits[0] = limit("7 Day", 100, 15 * week);
	assert.equal(usagePools(providers)[0].limits[0].full, true);
	assert.deepEqual(usagePools(providers.slice(0, 2)), []);
});

test("pool pace is the mean of the accounts' elapsed shares minus the pool's used share", () => {
	const week = 7 * 86_400_000;
	const now = 10 * week;
	// One account 2 days into its week at 44%, the other 8 hours before its reset at 100%.
	const a = { label: "7 Day", usedPercent: 44, resetsAt: now + 5 * 86_400_000, windowMs: week, status: "ok" };
	const b = { label: "7 Day", usedPercent: 100, resetsAt: now + 8 * 3_600_000, windowMs: week, status: "exhausted" };
	const pooled = { label: "7 Day", usedPercent: 72, full: false, members: [a, b] };
	// Elapsed: 28.57% and 95.24%, mean 61.9; used 72. Each account alone: 15 and 5 over pace.
	assert.equal(poolHeadroom(pooled, now), -10);
	assert.equal(paceHeadroom(a, now), -15);
	assert.equal(paceHeadroom(b, now), -5);
	assert.equal(poolHeadroom({ ...pooled, members: [a, { ...b, windowMs: undefined }] }, now), undefined);
});

test("a limit warning for an omp pass window does not silence the other window", () => {
	const shown: string[] = [];
	const showWarningMessage = vscode.window.showWarningMessage;
	Object.assign(vscode.window, {
		showWarningMessage: async (message: string) => {
			shown.push(message.replace(/ \(resets .*\)$/, ""));
			return undefined;
		},
	});
	const now = Date.now();
	let snapshot: UsageSnapshot | undefined;
	const changed = new vscode.EventEmitter<UsageSnapshot>();
	const usage = {
		get current() {
			return snapshot;
		},
		onDidChange: changed.event,
		refresh: async () => {},
	};
	const refreshed = (used5h: number, usedWeekly: number) => {
		snapshot = { providers: parseUsage(JSON.stringify({ reports: [stencilReport("acct-a", used5h, usedWeekly, now)] })), fetchedAt: now };
		changed.fire(snapshot);
	};
	const stored = new Map<string, unknown>();
	const state = {
		get: (key: string, fallback?: unknown) => (stored.has(key) ? stored.get(key) : fallback),
		update: async (key: string, value: unknown) => void stored.set(key, value),
	};
	const monitor = new UsageMonitor(usage as unknown as UsageService, state as unknown as vscode.Memento);
	try {
		refreshed(0.85, 0.5);
		assert.deepEqual(shown, ["omp pass Pro 5 Hour limit at 85%"]);
		refreshed(0.88, 0.93);
		assert.deepEqual(shown, ["omp pass Pro 5 Hour limit at 85%", "omp pass Pro Weekly limit at 93%"]);
		// Each window warns once until it resets.
		refreshed(0.95, 0.97);
		assert.equal(shown.length, 2);
	} finally {
		monitor.dispose();
		Object.assign(vscode.window, { showWarningMessage });
	}
});
