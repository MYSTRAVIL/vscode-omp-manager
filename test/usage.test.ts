import assert = require("node:assert/strict");
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
	paceHeadroom,
	parseUsage,
	poolHeadroom,
	type UsageProvider,
	UsageService,
	type UsageSnapshot,
	usagePools,
} from "../src/usage";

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
