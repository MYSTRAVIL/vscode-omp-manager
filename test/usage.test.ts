import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { type AccountFact, parseUsage } from "@mystravil/omp-usage";
import * as vscode from "vscode";
import { providerViews, UsageService, type UsageSnapshot, usageGroups } from "../src/usage";
import { UsageMonitor } from "../src/usageMonitor";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// A Wednesday, 4 PM local time.
const NOW = new Date(2026, 11, 23, 16, 0).getTime();

const LIMITS = {
	hours: { id: "anthropic:5h", label: "Claude 5 Hour", window: { id: "5h", label: "5 Hour", durationMs: 5 * HOUR } },
	week: { id: "anthropic:7d", label: "Claude 7 Day", window: { id: "7d", label: "7 Day", durationMs: 7 * DAY } },
	fable: { id: "anthropic:7d:fable", label: "Claude 7 Day (Fable)", window: { id: "7d", label: "7 Day", durationMs: 7 * DAY } },
};
function limit(kind: keyof typeof LIMITS, used: number, resetsAt: number) {
	const { window, ...rest } = LIMITS[kind];
	return { ...rest, window: { ...window, resetsAt }, amount: { usedFraction: used, unit: "percent" }, status: used >= 1 ? "exhausted" : "ok" };
}
/** A Claude account's report in the shape of `omp usage --json`. */
function report(name: string, limits: unknown[], more: { fetchedAt?: number; headersUpdatedAt?: number; resets?: unknown[] } = {}) {
	return {
		provider: "anthropic",
		fetchedAt: more.fetchedAt ?? NOW,
		limits,
		metadata: { accountId: `id-${name}`, email: `${name}@example.com`, subscriptionPlan: "Max 20x", headersUpdatedAt: more.headersUpdatedAt },
		...(more.resets ? { resetCredits: { credits: more.resets } } : {}),
	};
}
const usageJson = (...reports: unknown[]) => JSON.stringify({ reports });
const facts = (...reports: unknown[]) => parseUsage(usageJson(...reports));

const DEFAULTS = { layout: "limits", showPace: true, resetDisplay: "both" };
const groups = (accounts: AccountFact[], options: Partial<typeof DEFAULTS> = {}) => usageGroups(providerViews(accounts, NOW), NOW, { ...DEFAULTS, ...options });
/** ICU puts a narrow no-break space before AM and PM. */
const plain = (value: string | undefined) => value?.replace(/\s/g, " ");

const getConfiguration = vscode.workspace.getConfiguration;
after(() => void Object.assign(vscode.workspace, { getConfiguration }));
/** Settings by their key under `section`. */
function configure(section: string, settings: Record<string, unknown>): void {
	Object.assign(vscode.workspace, {
		getConfiguration: (asked: string) => ({
			get: <V>(key: string, fallback?: V) => (asked === section && key in settings ? settings[key] : fallback),
		}),
	});
}

const first = report("first", [limit("hours", 1, NOW + 2 * HOUR), limit("week", 0.38, NOW + 2 * DAY)], { headersUpdatedAt: NOW - HOUR / 10 });
const second = report("second", [limit("week", 0.02, NOW + 4 * DAY)], {
	resets: [
		{ clears: ["anthropic:7d"], expiresAt: new Date(NOW + 2 * DAY).toISOString(), remainingCount: 2 },
		{ clears: ["anthropic:7d"], expiresAt: new Date(NOW + 60 * DAY).toISOString() },
	],
});

test("limits layout: a limit two accounts have gets a row for each, one account's limit names it and says when it resets", () => {
	const [claude, ...others] = groups(facts(first, second));
	assert.deepEqual(others, []);
	assert.deepEqual([claude.name, claude.top], ["Claude", "100%"]);
	const [hours, week] = claude.limits;
	assert.deepEqual([hours.label, hours.account, hours.note, hours.tone, hours.percent, hours.rows], ["5 hours", "first", "used up", "full", "100%", []]);
	assert.deepEqual([hours.countdown, plain(hours.clock)], ["Resets in 2h", "6 PM"]);
	assert.deepEqual([week.label, week.account, week.note, week.percent, week.countdown, week.clock], ["Week", undefined, "37% under pace", "20%", undefined, undefined]);
	assert.deepEqual(
		week.rows.map((r) => [r.account, r.inUse, r.percent, r.pace, r.countdown, plain(r.clock), r.tip]),
		[
			["first", true, "38%", "−33", "2d", "Fri 4 PM", "33% under pace"],
			["second", false, "2%", "−41", "4d", "Sun 4 PM", "41% under pace"],
		],
	);
	assert.deepEqual(
		claude.resets.map((r) => [r.account, r.count, r.clears, plain(r.expires), r.soon]),
		[
			["second", 2, "Week", "Fri 4 PM", true],
			["second", undefined, "Week", "Feb 21", false],
		],
	);
});

test("accounts layout: the totals of what two accounts share, then each account with its own limits, pace and saved resets", () => {
	const [pool, one, two] = groups(facts(first, second), { layout: "accounts" });
	// The keys collapse state was stored under before the layouts.
	assert.deepEqual([pool.key, one.key, two.key], ["pool:anthropic", "anthropic:id-first", "anthropic:id-second"]);
	assert.deepEqual([pool.name, one.name, two.name], ["Claude, 2 accounts", "Claude first", "Claude second"]);
	assert.deepEqual(pool.limits.map((l) => [l.label, l.percent, l.note, l.countdown]), [["Week", "20%", "37% under pace", "Next reset in 2d"]]);
	assert.deepEqual([one.inUse, two.inUse], [true, false]);
	assert.deepEqual(one.limits.map((l) => [l.label, l.percent, l.note, l.countdown, l.tip]), [
		["5 hours", "100%", "40% over pace", "Resets in 2h", undefined],
		["Week", "38%", "33% under pace", "Resets in 2d", undefined],
	]);
	assert.deepEqual([pool.resets.length, one.resets.length], [0, 0]);
	assert.deepEqual(two.resets.map((r) => [r.account, r.clears]), [[undefined, "Week"], [undefined, "Week"]]);
});

test("an account's row says its own pace, and marks the one that runs out while the total does not", () => {
	const week = (one: unknown, two: unknown, options = {}) => groups(facts(one, two), options)[0].limits[0];
	const rows = (...args: Parameters<typeof week>) => week(...args).rows.map((r) => [r.pace, r.runsOut]);
	// Half of each week has passed.
	const half = (name: string, used: number, more = {}) => report(name, [limit("week", used, NOW + 3.5 * DAY)], more);
	const uneven = week(half("first", 0.7), half("second", 0.1));
	assert.equal(uneven.note, "10% under pace");
	assert.deepEqual(rows(half("first", 0.7), half("second", 0.1)), [["+20", true], ["−40", false]]);
	assert.deepEqual(rows(half("first", 0.5), half("second", 0.52)), [["0", false], ["+2", false]]);
	assert.deepEqual(rows(half("first", 1), half("second", 0.5, { fetchedAt: NOW - HOUR })), [[undefined, false], [undefined, false]]);
	assert.deepEqual(rows(half("first", 0.7), half("second", 0.1), { showPace: false }), [[undefined, true], [undefined, false]]);
	// Over pace, but the first account resets before the total could run out: no time to give.
	const over = [report("first", [limit("week", 0.9, NOW + HOUR)]), report("second", [limit("week", 0.5, NOW + 6 * DAY)])] as const;
	assert.match(week(...over).note ?? "", /^\d+% over pace$/);
	assert.match(week(...over, { showPace: false }).note ?? "", /^\d+% over pace$/);
});

test("limits fold under a key of their own in the limits layout, and not at all in the accounts layout", () => {
	const keys = (layout: string) => groups(facts(first, second), { layout }).flatMap((g) => g.limits.map((l) => l.key));
	assert.deepEqual(keys("limits"), ["anthropic:5 hours", "anthropic:Week"]);
	assert.ok(keys("accounts").every((key) => key === undefined));
});

test("a folded limit says its pace or when it runs out, or else that the reading is old or past its reset", () => {
	const notes = (...reports: unknown[]) => groups(facts(...reports))[0].limits.map((l) => l.foldedNote);
	assert.deepEqual(notes(first, second), ["used up", "37% under pace"]);
	assert.deepEqual(notes(report("first", [limit("week", 0.9, NOW + DAY)], { fetchedAt: NOW - 40 * 60_000 })), ["40m old"]);
	assert.deepEqual(notes(report("first", [limit("week", 0.9, NOW - HOUR)]), report("second", [limit("week", 0.2, NOW - HOUR)])), ["reset due"]);
	const old = (name: string, minutes: number) => report(name, [limit("week", 0.2, NOW + DAY)], { fetchedAt: NOW - minutes * 60_000 });
	assert.deepEqual(notes(old("first", 90), old("second", 40)), ["40m old"]);
	// Without pace, it stays away here too.
	assert.deepEqual(groups(facts(first), { showPace: false })[0].limits.map((l) => l.foldedNote), ["used up", undefined]);
});

test("accounts layout: totals of only old readings say their age, and past every reset that it is due", () => {
	const [old] = groups(facts(...["first", "second"].map((name) => report(name, [limit("week", 0.2, NOW + DAY)], { fetchedAt: NOW - 40 * 60_000 }))), { layout: "accounts" });
	assert.deepEqual([old.name, old.limits[0].dim, old.limits[0].state, old.limits[0].countdown], ["Claude, 2 accounts", true, "40m old", undefined]);
	const [due] = groups(facts(...["first", "second"].map((name) => report(name, [limit("week", 0.2, NOW - HOUR)]))), { layout: "accounts" });
	assert.deepEqual([due.limits[0].percent, due.limits[0].state], ["–", "reset due"]);
});

test("accounts layout: one account has no totals", () => {
	assert.deepEqual(groups(facts(first), { layout: "accounts" }).map((g) => g.name), ["Claude Max 20x"]);
});

test("an old reading shows its age instead of its reset times", () => {
	const old = report("second", [limit("week", 0.12, NOW + 4 * DAY)], { fetchedAt: NOW - 40 * 60_000 });
	const [, row] = groups(facts(first, old))[0].limits[1].rows;
	assert.deepEqual([row.dim, row.percent, row.state, row.countdown, row.clock], [true, "12%", "40m old", undefined, undefined]);
	const [alone] = groups(facts(old))[0].limits;
	assert.deepEqual([alone.dim, alone.note, alone.state, alone.countdown, alone.clock], [true, undefined, "40m old", undefined, undefined]);
	const [, fresh, stale] = groups(facts(first, old), { layout: "accounts" });
	assert.deepEqual([fresh.limits[0].state, stale.limits[0].state], [undefined, "40m old"]);
});

test("a reading from before its reset shows no percent, also under a collapsed heading", () => {
	const past = report("first", [limit("week", 0.9, NOW - HOUR)]);
	const [claude] = groups(facts(past));
	assert.deepEqual([claude.top, claude.limits[0].percent, claude.limits[0].state, claude.limits[0].clock], ["–", "–", "reset due", undefined]);
	// The other account's reading still counts.
	assert.equal(groups(facts(past, second))[0].top, "2%");
});

test("showPace off hides the mark, the pace and a verdict that all is well, and keeps the others", () => {
	const spent = report("first", [limit("hours", 1, NOW + 2 * HOUR), limit("week", 0.38, NOW + 2 * DAY), limit("fable", 0.88, NOW + 2 * DAY)]);
	const [claude] = groups(facts(spent), { showPace: false });
	assert.deepEqual(claude.limits.map((l) => l.note), ["used up", undefined, "runs out in 16h"]);
	assert.ok(claude.limits.every((l) => l.elapsed === undefined && l.tip === undefined));
	const [account] = groups(facts(spent), { showPace: false, layout: "accounts" });
	assert.ok(account.limits.every((l) => l.note === undefined && l.elapsed === undefined));
});

test("resetDisplay picks the countdown or the time, on a limit and on the account rows", () => {
	for (const [resetDisplay, countdown, clock] of [["countdown", true, false], ["time", false, true]] as const) {
		const [hours, week] = groups(facts(first, second), { resetDisplay })[0].limits;
		for (const drawn of [hours, ...week.rows]) assert.deepEqual([!!drawn.countdown, !!drawn.clock], [countdown, clock]);
	}
});

test("providers without a reading, and those the setting leaves out, do not show", () => {
	const codex = { provider: "openai-codex", limits: [{ label: "7 days", amount: { usedFraction: 0.1 } }] };
	const all = facts(second, codex, { provider: "openai", limits: [] });
	assert.deepEqual(groups(all).map((g) => g.name), ["Claude", "Codex"]);
	configure("omp.usage", { providers: ["openai-codex"] });
	try {
		assert.deepEqual(groups(all).map((g) => g.name), ["Codex"]);
	} finally {
		configure("", {});
	}
});

test("a failed run keeps the last reading and says what went wrong", async () => {
	const runs: (string | Error)[] = [usageJson(first), new Error("omp failed\nat somewhere"), "not json"];
	const usage = new UsageService(async () => {
		const next = runs.shift() ?? "";
		if (next instanceof Error) throw next;
		return next;
	});
	try {
		await usage.refresh();
		const good = usage.current;
		assert.equal(good?.facts.length, 1);
		await usage.refresh();
		assert.equal(usage.current?.error, "omp failed");
		assert.deepEqual(usage.current?.facts, good?.facts);
		await usage.refresh();
		assert.ok(usage.current?.error);
		assert.deepEqual(usage.current?.facts, good?.facts);
	} finally {
		usage.dispose();
	}
});

test("a new reading keeps what omp left out of it: the last request served and the limits of a failed fetch", async () => {
	const runs = [usageJson(first), usageJson({ ...first, limits: [], metadata: { ...first.metadata, headersUpdatedAt: undefined } })];
	const usage = new UsageService(async () => runs.shift() ?? "");
	try {
		await usage.refresh();
		await usage.refresh();
		assert.equal(usage.current?.facts[0].servedAt, NOW - HOUR / 10);
		assert.equal(usage.current?.facts[0].limits.length, 2);
	} finally {
		usage.dispose();
	}
});

test("a name from the settings wins over the names file and applies at once; the file applies at a refresh", async () => {
	const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-usage-names-"));
	const onDidChangeConfiguration = vscode.workspace.onDidChangeConfiguration;
	const config = new vscode.EventEmitter<{ affectsConfiguration(key: string): boolean }>();
	const settings: Record<string, unknown> = {};
	Object.assign(vscode.workspace, {
		onDidChangeConfiguration: config.event,
		getConfiguration: () => ({ get: <V>(key: string, fallback?: V) => (key in settings ? settings[key] : fallback) }),
	});
	settings.agentDir = agentDir;
	const names = (byEmail: Record<string, string>) => fs.writeFileSync(path.join(agentDir, "usage-names.json"), JSON.stringify(byEmail));
	names({ "First@example.com": "file one", "second@example.com": "file two" });
	const usage = new UsageService(async () => usageJson(first, second));
	const shown = () => usage.current?.facts.map((f) => f.name);
	try {
		await usage.refresh();
		assert.deepEqual(shown(), ["file one", "file two"]);
		// By email in another case, and by account id where the file has the email.
		settings.accountNames = { "first@example.com": "mine", "id-second": "mine too" };
		config.fire({ affectsConfiguration: (key) => key === "omp.usage.accountNames" });
		assert.deepEqual(shown(), ["mine", "mine too"]);
		settings.accountNames = {};
		names({ "first@example.com": "new" });
		await usage.refresh();
		assert.deepEqual(shown(), ["new", undefined]);
	} finally {
		usage.dispose();
		Object.assign(vscode.workspace, { onDidChangeConfiguration, getConfiguration });
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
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

/** A monitor on readings the test sets, with what it warned about and what its status bar item shows. */
function monitored(settings: Record<string, unknown> = {}) {
	const shown: string[] = [];
	const item: { text?: string; tooltip?: string; backgroundColor?: { id: string }; visible?: boolean } = {};
	const { showWarningMessage, createStatusBarItem } = vscode.window;
	Object.assign(vscode.window, {
		showWarningMessage: async (message: string) => void shown.push(plain(message) ?? ""),
		createStatusBarItem: () => Object.assign(item, { show: () => (item.visible = true), hide: () => (item.visible = false), dispose() {} }),
	});
	configure("omp.usage", settings);
	let snapshot: UsageSnapshot | undefined;
	const changed = new vscode.EventEmitter<UsageSnapshot>();
	const usage = {
		get current() {
			return snapshot;
		},
		onDidChange: changed.event,
		refresh: async () => {},
	};
	const stored = new Map<string, unknown>();
	const state = {
		get: (key: string, fallback?: unknown) => (stored.has(key) ? stored.get(key) : fallback),
		update: async (key: string, value: unknown) => void stored.set(key, value),
	};
	const monitor = new UsageMonitor(usage as unknown as UsageService, state as unknown as vscode.Memento);
	return {
		shown,
		item,
		read: (...reports: unknown[]) => {
			snapshot = { facts: facts(...reports), fetchedAt: Date.now() };
			changed.fire(snapshot);
		},
		dispose: () => {
			monitor.dispose();
			configure("", {});
			Object.assign(vscode.window, { showWarningMessage, createStatusBarItem });
		},
	};
}

test("each limit warns once until it resets, whatever the others did", () => {
	const now = Date.now();
	const m = monitored();
	const read = (hours: number, week: number) =>
		m.read(report("first", [limit("hours", hours, now + HOUR), limit("week", week, now + DAY)], { fetchedAt: now }));
	try {
		read(0.85, 0.5);
		assert.equal(m.shown.length, 1);
		assert.match(m.shown[0], /^Claude Max 20x 5 hours limit at 85%, runs out in 4\dm \(resets .+\)$/);
		read(0.88, 0.93);
		assert.equal(m.shown.length, 2);
		assert.match(m.shown[1], /^Claude Max 20x Week limit at 93%/);
		read(0.95, 0.97);
		assert.equal(m.shown.length, 2);
	} finally {
		m.dispose();
	}
});

test("an old reading and one from before the reset do not warn", () => {
	const now = Date.now();
	const m = monitored();
	try {
		m.read(
			report("first", [limit("week", 0.9, now + DAY)], { fetchedAt: now - HOUR }),
			report("second", [limit("week", 0.9, now - 60_000)], { fetchedAt: now }),
		);
		assert.deepEqual(m.shown, []);
	} finally {
		m.dispose();
	}
});

test("the tooltip gives the age of totals whose readings are all old", () => {
	const now = Date.now();
	const m = monitored({ statusBar: true, notifyOnWarn: false });
	try {
		m.read(...["first", "second"].map((name) => report(name, [limit("week", 0.2, now + DAY)], { fetchedAt: now - 39.5 * 60_000 })));
		assert.equal(m.item.tooltip?.split("\n")[0], "Claude, 2 accounts Week: 20%, 40m old");
	} finally {
		m.dispose();
	}
});

test("the status bar shows the most-used limit that still counts, and its tooltip every limit", () => {
	const now = Date.now();
	const m = monitored({ statusBar: true, notifyOnWarn: false });
	try {
		m.read(
			report("first", [limit("hours", 1, now - 60_000), limit("week", 0.85, now + 6 * DAY)], { fetchedAt: now }),
			report("second", [limit("week", 0.12, now + 2 * DAY)], { fetchedAt: now }),
		);
		assert.equal(m.item.visible, true);
		assert.equal(m.item.text, "$(pulse) Claude first 85% · 6d");
		assert.equal(m.item.backgroundColor?.id, "statusBarItem.warningBackground");
		const lines = plain(m.item.tooltip?.replaceAll("\n", "|"))?.split("|") ?? [];
		assert.match(lines[0], /^Claude, 2 accounts Week: 49%, .+, next reset /);
		assert.ok(lines.includes("Claude first 5 hours: –, reset due"), lines.join("\n"));
		assert.match(lines.find((l) => l.startsWith("Claude first Week")) ?? "", /: 85%, runs out in .+, resets /);
		assert.match(lines.find((l) => l.startsWith("Claude second Week")) ?? "", /: 12%, \d+% under pace, resets /);
	} finally {
		m.dispose();
	}
});
