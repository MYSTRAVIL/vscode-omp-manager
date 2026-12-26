import * as crypto from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import { isWithin, normPath } from "./config";
import type { SessionIndex, SessionInfo } from "./sessions";
import type { SessionState, SessionTracker } from "./tracker";
import { providerViews, refreshMinutes, showPace, type UsageService, usageGroups } from "./usage";
import { worktreeFolders } from "./worktrees";

// One webview holds both sections. Separate VS Code views split the sidebar height
// between them and cannot size to content; here usage takes its natural height and
// the session list fills and scrolls in the rest.
const CSS = `
:root { color-scheme: light dark; --inset: 8px; --lane: 10px; }
html, body { height: 100%; }
/* VS Code's default webview style pads the body 20px; sections and the list reach the sidebar edges, as in native views. */
body { margin: 0; padding: 0; display: flex; flex-direction: column; overflow: hidden; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); }
button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; }
.muted { color: var(--vscode-descriptionForeground); }
.error { color: var(--vscode-errorForeground); margin: 6px 0; }
.link { display: block; padding: 0; margin: 6px 0; color: var(--vscode-textLink-foreground); }
.link:hover { text-decoration: underline; }
.link:focus-visible { outline: 1px solid var(--vscode-focusBorder); }

section { display: flex; flex-direction: column; min-height: 0; }
section + section { border-top: 1px solid var(--vscode-sideBarSectionHeader-border, var(--vscode-panel-border, transparent)); }
#usage { flex: none; }
#sessions { flex: 1 1 auto; }
section.collapsed { flex: none; }
section.collapsed .body { display: none; }
.head { display: flex; align-items: center; gap: 2px; width: 100%; height: 22px; padding: 0 8px 0 2px; font-size: 11px; font-weight: 700; text-transform: uppercase; text-align: left; color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-foreground)); }
.head:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
.chev { flex: none; transition: transform .1s; }
section.collapsed .chev { transform: rotate(-90deg); }
/* Content ends where the list's scrollbar lane begins, so everything shares one right edge. */
.body { padding: 0 var(--lane) 10px var(--inset); }
#sessions .body { display: flex; flex-direction: column; flex: 1; min-height: 0; padding-bottom: 0; }
section.collapsed#sessions .body { display: none; }

.provider, .group { font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--vscode-descriptionForeground); }
.provider { display: flex; align-items: center; gap: 2px; width: 100%; margin: 8px 0; padding: 1px 4px 1px 0; border-radius: 3px; text-align: left; }
.provider:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
.provider .dot { margin-right: 4px; }
.provider .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.provider.collapsed .chev { transform: rotate(-90deg); }
.limit { margin: 0 0 12px; }
.limit:last-child { margin-bottom: 2px; }
/* Folded limits stand like the rows of a list. */
.limit.folded { margin-bottom: 0; }
.limit.folded .row { padding: 2px 0; margin-bottom: 0; }
.limit.folded + .limit:not(.folded) { margin-top: 4px; }
.dim { opacity: .65; }
/* One line: when it gets narrow the account's name gives way first, then the note. */
.row { display: flex; align-items: baseline; margin-bottom: 5px; white-space: nowrap; }
.row span, .rows span, .saved span, .reset span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
button.row { width: 100%; padding: 0; text-align: left; }
button.row:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; border-radius: 1px; }
/* After the label, so labels stay in line with the bars. Its place is always kept, so nothing moves when it shows. */
.row .chev { visibility: hidden; order: 1; align-self: center; margin: 0 -7px 0 -1px; color: var(--vscode-descriptionForeground); }
.row .note, .row .can, .row .percent { order: 2; }
.row:hover .chev, .row:focus-visible .chev, .folded .chev { visibility: visible; }
.folded .chev { transform: rotate(-90deg); }
.row .what { flex: none; max-width: 60%; }
.row .who { flex-shrink: 1000000; font-size: 11px; margin-left: 8px; }
.row .note { font-size: 11px; margin-left: auto; padding-left: 8px; }
.row .can { flex: none; align-self: center; margin-left: 4px; }
.row .percent { flex: none; margin-left: 6px; }
.warn { color: var(--vscode-editorWarning-foreground); }
.full { color: var(--vscode-errorForeground); }
.bar { position: relative; height: 4px; border-radius: 2px; background: var(--vscode-editorWidget-border, rgba(128,128,128,.25)); overflow: hidden; }
.fill { height: 100%; background: var(--vscode-descriptionForeground); }
.fill.warn { background: var(--vscode-editorWarning-foreground); }
.fill.full { background: var(--vscode-errorForeground); }
/* Where usage would be at an even pace through the window. The sidebar-colored edges keep it visible on any fill color. */
.mark { position: absolute; top: 0; bottom: 0; width: 2px; margin-left: -1px; background: var(--vscode-foreground); box-shadow: 0 0 0 1px var(--vscode-sideBar-background, var(--vscode-editor-background)); }
.reset { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; margin-top: 4px; }
/* omp-usage says "reset due"; here it starts a line. */
.reset span:first-child::first-letter { text-transform: uppercase; }
/* The local time keeps its right-hand place when the countdown is hidden. */
.reset .at { flex: none; margin-left: auto; }
/* The accounts of a limit. All rows share the columns, and a column without content takes no space. */
.rows { display: grid; grid-template-columns: fit-content(35%) minmax(20px, 1fr) repeat(4, auto); font-size: 11px; }
.acct { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; align-items: center; margin-top: 6px; }
.acct .name { min-width: 52px; margin-right: 6px; }
.acct .name .dot { display: inline-block; margin-right: 5px; vertical-align: 1px; }
.acct .percent, .acct .pace, .acct .in, .acct .at, .acct .state { padding-left: 6px; text-align: right; }
.acct .percent { min-width: 30px; }
.acct .pace { grid-column: 4; }
.acct .in { grid-column: 5; min-width: 42px; }
.acct .at { grid-column: 6; min-width: 62px; }
.acct .state { grid-column: 4 / -1; }
.dot.on { background: var(--vscode-foreground); }
.saved { display: grid; grid-template-columns: auto fit-content(35%) minmax(0, 1fr) auto; column-gap: 6px; row-gap: 4px; font-size: 11px; }
.saved .what { grid-column: 1 / -1; font-size: var(--vscode-font-size); }
.saved .one { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; align-items: center; color: var(--vscode-descriptionForeground); }
.saved .one.soon { color: var(--vscode-foreground); }
.saved .icon { display: flex; align-items: center; gap: 3px; }
.saved .clears { grid-column-end: 4; }
.saved .icon + .clears { grid-column-start: 2; }
.saved .expires { text-align: right; }
/* Below 280px of content the countdown goes, then the small bars and the word "expires". */
@media (max-width: 275px) { .rows.both .in { display: none; } }
@media (max-width: 249px) { .row .who { display: none; } }
@media (max-width: 229px) { .acct .bar, .saved .wide { display: none; } .acct .percent { grid-column: 3; } .acct .name { grid-column: 1 / 3; } }

.new { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 4px; margin: 4px 0 8px; border-radius: 4px; text-align: left; }
.new:hover, .item:hover { background: var(--vscode-list-hoverBackground); }
.new svg { flex: none; }
.search { display: flex; align-items: center; gap: 6px; padding: 4px 6px; margin-bottom: 8px; border: 1px solid var(--vscode-input-border, transparent); background: var(--vscode-input-background); border-radius: 4px; }
.search:focus-within { border-color: var(--vscode-focusBorder); }
.search input { flex: 1; min-width: 0; border: 0; outline: 0; background: none; color: var(--vscode-input-foreground); font: inherit; }
/* The list reaches the right edge so its scrollbar sits there, as in native lists. The stable
   gutter is the lane width, so rows end on the same edge as the search box and the meters,
   whether or not the list scrolls. */
#list { flex: 1; min-height: 0; overflow-x: hidden; overflow-y: auto; scrollbar-gutter: stable; margin-right: calc(-1 * var(--lane)); padding-bottom: 12px; }
/* Native list scrollbars: 10px, square, no arrows or track, thumb shown while the list is hovered
   or scrolling. VS Code's default webview style sets scrollbar-color, which makes Chromium ignore these. */
html { scrollbar-color: auto; }
::-webkit-scrollbar { width: var(--lane); height: var(--lane); }
/* Chromium repaints a scrollbar only when its element's own style changes, so hover and scrolling
   set a variable on the list instead of matching the thumb. */
::-webkit-scrollbar-thumb { background-color: var(--thumb, transparent); }
#list:hover, #list.scrolling { --thumb: var(--vscode-scrollbarSlider-background); }
#list::-webkit-scrollbar-thumb:hover { background-color: var(--vscode-scrollbarSlider-hoverBackground); }
#list::-webkit-scrollbar-thumb:active { background-color: var(--vscode-scrollbarSlider-activeBackground); }
.item { display: flex; align-items: center; gap: 8px; width: 100%; padding: 5px 4px; border-radius: 4px; text-align: left; }
.item:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
.title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.detail { display: block; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.time { flex: none; font-size: 11px; }
.dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: transparent; }
.dot.idle { background: var(--vscode-testing-iconPassed, #3fb950); }
.dot.working { background: var(--vscode-progressBar-background, #0078d4); animation: pulse 1.2s ease-in-out infinite; }
.dot.waiting { background: var(--vscode-editorWarning-foreground, #cca700); }
/* Resumed, and omp has not reported yet: it can take several seconds to boot and paint. */
.dot.launching { box-shadow: inset 0 0 0 1px var(--vscode-descriptionForeground); animation: pulse 1.2s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: .3; } }
@media (prefers-reduced-motion: reduce) { .dot.working, .dot.launching { animation: none; } }
.group { display: flex; align-items: center; margin: 10px 0 4px; }
.group:first-child { margin-top: 0; }
.gtoggle { display: flex; align-items: center; gap: 2px; flex: 1; min-width: 0; padding: 1px 4px 1px 0; border-radius: 3px; text-align: left; white-space: nowrap; }
.gtoggle:focus-visible, .gnew:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
.group.collapsed .chev { transform: rotate(-90deg); }
.label { display: flex; min-width: 0; }
/* A long folder path gives way before its last segment, which tells groups apart and ellipsizes only when it alone is too wide. */
.label span { overflow: hidden; text-overflow: ellipsis; }
.label span:last-child { flex: none; max-width: 100%; }
.count { margin-left: auto; padding-left: 8px; font-weight: 400; }
/* New session in this folder; shown while the header is hovered or the button has focus. */
.gnew { flex: none; display: flex; padding: 1px; border-radius: 3px; opacity: 0; }
.group:hover .gnew, .gnew:focus-visible { opacity: 1; }
.gnew:hover { background: var(--vscode-toolbar-hoverBackground); }
`;

const CHEVRON_SVG = `<svg class="chev" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M7.976 10.072l4.357-4.357.62.618L8.284 11h-.618L3 6.333l.619-.618 4.357 4.357z"/></svg>`;
const PLUS_SVG = `<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M14 7v1H8v6H7V8H1V7h6V1h1v6h6z"/></svg>`;
const RESET_SVG = `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3.67 2.4V6h3.6M3.67 6a5 5 0 1 1-.59 3.4"/></svg>`;
const SEARCH_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" class="muted"><path d="M15.25 14.19l-4.07-4.07a5.5 5.5 0 1 0-1.06 1.06l4.07 4.07 1.06-1.06zM6.5 11a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9z"/></svg>`;

const BODY = `
<section id="usage">
	<button class="head" data-section="usage" aria-expanded="true">${CHEVRON_SVG}<span>Account &amp; Usage</span></button>
	<div class="body" id="usage-body"></div>
</section>
<section id="sessions">
	<button class="head" data-section="sessions" aria-expanded="true">${CHEVRON_SVG}<span>Session Manager</span></button>
	<div class="body">
		<button class="new" id="new">${PLUS_SVG}<span>New session</span></button>
		<div class="search">${SEARCH_SVG}<input id="q" placeholder="Search sessions" aria-label="Search sessions"></div>
		<div id="list"></div>
	</div>
</section>`;

const SCRIPT = `
const vscode = acquireVsCodeApi();
const CHEVRON = ${JSON.stringify(CHEVRON_SVG)}, RESET = ${JSON.stringify(RESET_SVG)}, PLUS = ${JSON.stringify(PLUS_SVG.replace('width="16" height="16"', 'width="14" height="14"'))};
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
function ago(ms) {
	const s = Math.max(0, (Date.now() - ms) / 1000);
	if (s < 60) return "now";
	if (s < 3600) return Math.floor(s / 60) + "m";
	if (s < 86400) return Math.floor(s / 3600) + "h";
	if (s < 604800) return Math.floor(s / 86400) + "d";
	return new Date(ms).toLocaleDateString();
}

// Collapse state survives the webview being hidden and restored.
const state = vscode.getState() || { collapsed: {} };
function applyCollapsed() {
	for (const head of document.querySelectorAll(".head")) {
		const id = head.dataset.section, collapsed = !!state.collapsed[id];
		document.getElementById(id).classList.toggle("collapsed", collapsed);
		head.setAttribute("aria-expanded", String(!collapsed));
	}
}
for (const head of document.querySelectorAll(".head")) {
	head.addEventListener("click", () => {
		state.collapsed[head.dataset.section] = !state.collapsed[head.dataset.section];
		vscode.setState(state);
		applyCollapsed();
	});
}
applyCollapsed();

const usageBody = document.getElementById("usage-body");
// The host sends every text ready to draw: see usageGroups in usage.ts.
let usage;
function span(cls, text) { return text === undefined ? "" : '<span class="' + cls + '">' + esc(text) + '</span>'; }
function tip(text) { return text === undefined ? "" : ' title="' + esc(text) + '"'; }
// A collapsible heading. A collapsed one still shows its highest usage.
function headingHtml(g, collapsed) {
	return '<button class="provider' + (collapsed ? " collapsed" : "") + '" data-fold="providers" data-key="' + esc(g.key) + '" aria-expanded="' + !collapsed + '">' + CHEVRON
		+ (g.inUse ? '<span class="dot on" title="In use"></span>' : "") + span("name", g.name) + (collapsed ? span("count", g.top) : "") + '</button>';
}
function barHtml(m) {
	return '<div class="bar"><div class="fill ' + m.tone + '" style="width:' + m.used + '%"></div>'
		+ (m.elapsed === undefined ? "" : '<div class="mark" style="left:' + m.elapsed + '%"></div>') + '</div>';
}
function accountHtml(a) {
	return '<div class="acct' + (a.dim ? " dim" : "") + '"' + tip(a.tip) + '>'
		+ '<span class="name muted" title="' + esc(a.account) + (a.inUse ? ", in use" : "") + '"><span class="dot' + (a.inUse ? " on" : "") + '"></span>' + esc(a.account) + '</span>'
		+ barHtml(a) + span("percent " + a.tone, a.percent) + span("pace " + (a.runsOut ? "warn" : "muted"), a.pace) + span("in muted", a.countdown) + span("at muted", a.clock) + span("state muted", a.state) + '</div>';
}
function limitHtml(l) {
	const under = span("", l.state === undefined ? l.countdown : l.state) + span("at", l.clock);
	const both = l.rows.some(a => a.countdown !== undefined && a.clock !== undefined);
	const folded = l.key !== undefined && !!state.limits[l.key];
	const note = folded ? l.foldedNote : l.note;
	return '<div class="limit' + (folded ? " folded" : "") + '"><div' + (l.dim ? ' class="dim"' : "") + tip(l.tip) + '>'
		+ (l.key === undefined ? '<div class="row">' : '<button class="row" data-fold="limits" data-key="' + esc(l.key) + '" aria-expanded="' + !folded + '">' + CHEVRON) + span("what", l.label) + span("who muted", l.account)
		+ '<span class="note ' + (l.tone === "normal" || l.note === undefined ? "muted" : l.tone) + '">' + (note === undefined ? "" : esc(note)) + '</span>'
		+ (l.canReset ? '<span class="can ' + l.tone + '" title="A saved reset would empty this limit">' + RESET + '</span>' : "")
		+ span("percent", l.percent) + (l.key === undefined ? '</div>' : '</button>') + (folded ? '</div></div>' : barHtml(l) + (under ? '<div class="reset muted">' + under + '</div>' : "") + '</div>'
		+ (l.rows.length ? '<div class="rows' + (both ? " both" : "") + '">' + l.rows.map(accountHtml).join("") + '</div>' : "") + '</div>');
}
function savedHtml(resets) {
	return '<div class="limit saved"><span class="what">Saved resets</span>' + resets.map(r =>
		'<div class="one' + (r.soon ? " soon" : "") + '"><span class="icon">' + RESET + (r.count === undefined ? "" : r.count + "×") + '</span>'
		+ span("", r.account) + '<span class="clears">' + esc(r.clears || "") + '</span>'
		+ '<span class="expires">' + (r.expires === undefined ? "" : '<span class="wide">expires </span>' + esc(r.expires)) + '</span></div>').join("") + '</div>';
}
function renderUsage() {
	if (!usage || !usage.groups) { usageBody.innerHTML = '<div class="muted">Loading usage…</div>'; return; }
	let html = usage.error ? '<div class="error">' + esc(usage.error) + '</div>' : "";
	if (usage.missing) html += '<button class="link" data-setting="omp.executable">Open the omp.executable setting</button>';
	if (!usage.groups.length && !usage.error) html += '<div class="muted">No usage data. Log in with omp first.</div>';
	for (const g of usage.groups) {
		const collapsed = !!state.providers[g.key];
		html += headingHtml(g, collapsed);
		if (!collapsed) html += g.limits.map(limitHtml).join("") + (g.resets.length ? savedHtml(g.resets) : "");
	}
	// A redraw comes at least once a minute; keep keyboard focus on the same heading or limit.
	const { fold, key } = document.activeElement && document.activeElement.dataset || {};
	usageBody.innerHTML = html;
	if (fold) for (const h of usageBody.querySelectorAll("[data-fold]")) if (h.dataset.fold === fold && h.dataset.key === key) h.focus({ preventScroll: true });
}
// Collapsed headings and folded limits by key: two accounts can share a heading.
state.providers = state.providers || {};
state.limits = state.limits || {};
usageBody.addEventListener("click", e => {
	const link = e.target.closest("[data-setting]");
	if (link) { vscode.postMessage({ type: "setting", id: link.dataset.setting }); return; }
	const head = e.target.closest("[data-fold]");
	if (!head) return;
	const key = head.dataset.key, collapsed = state[head.dataset.fold];
	if (collapsed[key]) delete collapsed[key];
	else collapsed[key] = true;
	vscode.setState(state);
	renderUsage();
});

const list = document.getElementById("list");
const q = document.getElementById("q");
let items = null, groupBy, elsewhere;
function group(ms) {
	const now = new Date();
	const day = 86400000, start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	if (ms >= start) return "Today";
	if (ms >= start - day) return "Yesterday";
	if (ms >= start - 6 * day) return "This week";
	return "Older";
}
const STATE_LABEL = { launching: "open, starting", idle: "open, idle", working: "open, working", waiting: "open, needs input" };
// Collapsed groups by key; ignored while searching so every match shows.
state.groups = state.groups || {};
function headHtml(key, label, count, collapsed, cwd) {
	if (groupBy === "none") return "";
	const cut = Math.max(0, label.lastIndexOf("/"), label.lastIndexOf("\\\\"));
	return '<div class="group' + (collapsed ? " collapsed" : "") + '">'
		+ '<button class="gtoggle" tabindex="-1" data-group="' + esc(key) + '" aria-expanded="' + !collapsed + '" title="' + esc(label) + '">' + CHEVRON
		+ '<span class="label"><span>' + esc(label.slice(0, cut)) + '</span><span>' + esc(label.slice(cut)) + '</span></span>'
		+ '<span class="count">' + count + '</span></button>'
		+ (cwd ? '<button class="gnew" data-cwd="' + esc(cwd) + '" title="New session in ' + esc(label) + '" aria-label="New session in ' + esc(label) + '">' + PLUS + '</button>' : "")
		+ '</div>';
}
function groupHtml(key, label, members, detail, cwd) {
	const collapsed = !searching && !!state.groups[key];
	return headHtml(key, label, members.length, collapsed, cwd) + (collapsed ? "" : members.map(s => rowHtml(s, detail(s))).join(""));
}
let searching = false;
// The rows on screen. While a row is pressed they stay, and "stale" remembers a redraw that came
// meanwhile: a click only counts on an element that is still there when the press ends.
let drawn = null, pressed = false, stale = false;
function release() {
	// After the click, which comes right after the release.
	if (pressed) setTimeout(() => { pressed = false; if (stale) renderSessions(); });
}
function rowHtml(s, detail) {
	const ctx = { webviewSection: "session", file: s.file, id: s.id, sessionOpen: !!s.state, preventDefaultContextMenuItems: true };
	return '<button class="item" tabindex="-1" data-file="' + esc(s.file) + '" data-vscode-context="' + esc(JSON.stringify(ctx)) + '"'
		+ ' title="' + esc(s.title) + (s.state ? " (" + STATE_LABEL[s.state] + ")" : "") + '">'
		+ '<span class="dot' + (s.state ? " " + s.state : "") + '"></span>'
		+ '<span class="title">' + esc(s.title) + (detail ? '<span class="detail muted">' + esc(detail) + '</span>' : "") + '</span>'
		+ '<span class="time muted">' + ago(s.time) + '</span></button>';
}
function draw(html) {
	if (html === drawn) return false;
	list.innerHTML = drawn = html;
	return true;
}
function renderSessions() {
	if (pressed) { stale = true; return; }
	stale = false;
	if (items === null) { draw('<div class="muted">Loading…</div>'); return; }
	const needle = q.value.trim().toLowerCase();
	searching = !!needle;
	const matched = needle ? items.filter(s => (s.title + " " + s.detail).toLowerCase().includes(needle)) : items;
	if (!matched.length) { draw('<div class="muted">' + (items.length ? "No matching sessions" : elsewhere ? "No sessions in this workspace" : "No sessions yet") + '</div>'); return; }
	// Open sessions lead; the rest keep their order inside their group. Only matched rows are
	// grouped, so a group the search empties loses its header too.
	const open = [], groups = new Map();
	for (const s of matched) {
		if (s.state) { open.push(s); continue; }
		const g = groupBy === "none" ? "" : groupBy === "folder" ? s.folder : group(s.time);
		const members = groups.get(g);
		if (members) members.push(s);
		else groups.set(g, [s]);
	}
	// Live sessions re-render this list about once a second; keep keyboard focus on the same row or header.
	const active = document.activeElement;
	const focused = active && active.classList.contains("item") ? "f:" + active.dataset.file : active && active.classList.contains("gtoggle") ? "g:" + active.dataset.group : null;
	let html = open.length ? groupHtml("open", "Open", open, s => s.detail) : "";
	// A folder header already names the folder each row's detail would repeat, and can start a session there.
	for (const [label, members] of groups) {
		html += groupBy === "folder"
			? groupHtml("folder:" + label, label, members, () => "", members[0].cwd)
			: groupHtml(groupBy + ":" + label, label, members, s => s.detail);
	}
	if (!draw(html)) return;
	const rows = navRows();
	const again = focused === null ? undefined : rows.find(r => (r.classList.contains("item") ? "f:" + r.dataset.file : "g:" + r.dataset.group) === focused);
	// One row is tabbable (roving tabindex); arrows move between rows and group headers.
	if (rows.length) (again || rows[0]).tabIndex = 0;
	if (again) again.focus({ preventScroll: true });
}
function navRows() { return [...list.querySelectorAll(".item, .gtoggle")]; }
function focusRow(row) {
	for (const r of list.querySelectorAll('.item[tabindex="0"], .gtoggle[tabindex="0"]')) r.tabIndex = -1;
	row.tabIndex = 0;
	row.focus();
}
document.getElementById("new").addEventListener("click", () => vscode.postMessage({ type: "new" }));
list.addEventListener("pointerdown", e => { if (e.button === 0) pressed = true; });
list.addEventListener("keydown", e => { if (e.key === " ") pressed = true; });
for (const type of ["pointerup", "pointercancel", "keyup", "blur"]) window.addEventListener(type, release);
// A press released outside the sidebar.
list.addEventListener("pointermove", e => { if (!e.buttons) release(); });
list.addEventListener("click", e => {
	const add = e.target.closest(".gnew");
	if (add) { vscode.postMessage({ type: "new", cwd: add.dataset.cwd }); return; }
	const toggle = e.target.closest(".gtoggle");
	if (toggle) {
		// Collapse only applies outside a search.
		if (searching) return;
		const key = toggle.dataset.group;
		if (state.groups[key]) delete state.groups[key];
		else state.groups[key] = true;
		vscode.setState(state);
		pressed = false;
		renderSessions();
		return;
	}
	const el = e.target.closest(".item");
	if (el) vscode.postMessage({ type: "open", file: el.dataset.file });
});
list.addEventListener("keydown", e => {
	const rows = navRows();
	const i = rows.indexOf(document.activeElement);
	if (i < 0) return;
	let next;
	if (e.key === "ArrowDown") next = rows[i + 1];
	else if (e.key === "ArrowUp") next = i > 0 ? rows[i - 1] : q;
	else if (e.key === "Home") next = rows[0];
	else if (e.key === "End") next = rows[rows.length - 1];
	else if (e.key === "Escape") next = q;
	else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && rows[i].classList.contains("gtoggle")) {
		// Like a tree: left collapses a header, right expands it.
		if ((rows[i].getAttribute("aria-expanded") === "true") === (e.key === "ArrowLeft")) rows[i].click();
		e.preventDefault();
		return;
	}
	else return;
	e.preventDefault();
	if (next === q) q.focus();
	else if (next) focusRow(next);
});
q.addEventListener("keydown", e => {
	if (!list.querySelector(".item, .gtoggle")) return;
	if (e.key === "ArrowDown") { e.preventDefault(); focusRow(navRows()[0]); }
	else if (e.key === "Enter" && list.querySelector(".item")) { e.preventDefault(); list.querySelector(".item").click(); }
});
q.addEventListener("input", renderSessions);
// Like native lists, the scrollbar thumb shows while the list is hovered or scrolling.
let scrollEnd;
list.addEventListener("scroll", () => {
	list.classList.add("scrolling");
	clearTimeout(scrollEnd);
	scrollEnd = setTimeout(() => list.classList.remove("scrolling"), 800);
});

window.addEventListener("message", e => {
	if (e.data.type === "usage") { usage = e.data; renderUsage(); }
	else if (e.data.type === "sessions") { ({ items, groupBy, elsewhere } = e.data); renderSessions(); }
});
setInterval(renderSessions, 60000);
renderUsage();
renderSessions();
vscode.postMessage({ type: "ready" });
`;

interface SessionItem {
	file: string;
	id: string;
	title: string;
	detail: string;
	/** Modified or created time, per `omp.sessions.sortBy`: the row shows it and date groups use it. */
	time: number;
	/** Group label when grouping by folder. */
	folder?: string;
	/** Where the session ran; a folder group's new-session button starts there. */
	cwd: string;
	/** Set only for sessions open in a terminal; "launching" until omp first reports. */
	state?: SessionState | "launching";
}

/** A workspace root goes by its name; anything else by the path its row shows as detail. */
function folderLabel(folder: vscode.WorkspaceFolder | undefined, rel: string, roots: number): string {
	if (!folder) return rel;
	if (!rel) return folder.name;
	// Each root can have a subfolder of the same name.
	return roots > 1 ? path.join(folder.name, rel) : rel;
}

/** The folders whose sessions are listed, or none when every session is. */
export function listedFolders(): string[] {
	if (vscode.workspace.getConfiguration("omp").get<string>("sessions.scope", "workspace") === "all") return [];
	return vscode.workspace.workspaceFolders?.flatMap((f) => worktreeFolders(f.uri.fsPath)) ?? [];
}

/**
 * The sessions to list: started in or under the open workspace folders or the same folders in
 * their repositories' other git worktrees (every session with scope "all" or when no folder is
 * open), newest first by sortBy. Empty ones, without showEmpty, and ones whose first prompt matches
 * hidePrompts are left out unless `open` (keyed by normPath) has them.
 */
export function workspaceSessions(index: SessionIndex, open: ReadonlyMap<string, unknown>): SessionInfo[] {
	const config = vscode.workspace.getConfiguration("omp");
	const folders = listedFolders();
	const showEmpty = config.get<boolean>("sessions.showEmpty", false);
	const hide: RegExp[] = [];
	for (const pattern of config.get<string[]>("sessions.hidePrompts", [])) {
		try {
			hide.push(new RegExp(pattern));
		} catch {
			// Not a regular expression: skipped, as the setting's description says.
		}
	}
	const sessions = index
		.list()
		.filter(
			({ prompt, empty, cwd, file }) =>
				(!folders.length || folders.some((f) => isWithin(cwd, f))) &&
				(((showEmpty || !empty) && (prompt === undefined || !hide.some((re) => re.test(prompt)))) || open.has(normPath(file))),
		);
	// The index lists by modified time already.
	if (config.get<string>("sessions.sortBy", "modified") === "created") sessions.sort((a, b) => b.created - a.created);
	return sessions;
}

export class OmpViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
	private view: vscode.WebviewView | undefined;
	private sessionsDirty = true;
	private usageTimer: NodeJS.Timeout | undefined;
	// Countdowns, verdicts and ages change between refreshes.
	private tickTimer: NodeJS.Timeout | undefined;
	private readonly subs: vscode.Disposable[] = [];

	constructor(
		private readonly index: SessionIndex,
		private readonly tracker: SessionTracker,
		private readonly usage: UsageService,
		/** `cwd`: set when started from a folder group's header. */
		private readonly onNew: (cwd?: string) => void,
	) {
		this.subs.push(
			usage.onDidChange(() => this.postUsage()),
			index.onDidChange(() => this.refreshSessions()),
			tracker.onDidChange(() => this.refreshSessions()),
			vscode.workspace.onDidChangeWorkspaceFolders(() => this.refreshSessions()),
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration("omp.usage.refreshMinutes")) this.scheduleUsage();
				if (e.affectsConfiguration("omp.usage")) this.postUsage();
				if (e.affectsConfiguration("omp.sessions")) this.refreshSessions();
			}),
		);
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		const nonce = crypto.randomBytes(16).toString("base64");
		view.webview.options = { enableScripts: true };
		view.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>${CSS}</style></head><body>${BODY}<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
		view.webview.onDidReceiveMessage((m) => {
			if (m?.type === "ready") {
				this.postUsage();
				this.refreshSessions(true);
			} else if (m?.type === "new") this.onNew(typeof m.cwd === "string" ? m.cwd : undefined);
			else if (m?.type === "setting") void vscode.commands.executeCommand("workbench.action.openSettings", m.id);
			else if (m?.type === "open" && typeof m.file === "string") this.open(m.file);
		});
		view.onDidChangeVisibility(() => {
			this.scheduleUsage();
			if (view.visible && this.sessionsDirty) this.refreshSessions();
		});
		view.onDidDispose(() => {
			this.view = undefined;
			this.scheduleUsage();
		});
		this.scheduleUsage();
	}

	/** Polls usage only while the view is visible; refreshes on reveal when stale. */
	private scheduleUsage(): void {
		clearInterval(this.usageTimer);
		clearInterval(this.tickTimer);
		this.usageTimer = this.tickTimer = undefined;
		if (!this.view?.visible) return;
		const minutes = refreshMinutes();
		const age = Date.now() - (this.usage.current?.fetchedAt ?? 0);
		if (age > 60_000) void this.usage.refresh();
		this.usageTimer = setInterval(() => void this.usage.refresh(), minutes * 60_000);
		this.tickTimer = setInterval(() => this.postUsage(), 60_000);
	}

	private postUsage(): void {
		if (!this.view) return;
		const snapshot = this.usage.current;
		const now = Date.now();
		const config = vscode.workspace.getConfiguration("omp.usage");
		void this.view.webview.postMessage({
			type: "usage",
			groups:
				snapshot &&
				usageGroups(providerViews(snapshot.facts, now), now, {
					layout: config.get<string>("layout", "limits"),
					showPace: showPace(),
					resetDisplay: config.get<string>("resetDisplay", "both"),
				}),
			error: snapshot?.error,
			missing: snapshot?.missing,
		});
	}

	refreshSessions(force = false): void {
		if (!this.view || (!this.view.visible && !force)) {
			this.sessionsDirty = true;
			return;
		}
		this.sessionsDirty = false;
		// The first call waits for the initial scan, which yields to the extension host as it goes.
		void this.index.ready().then(() => this.postSessions());
	}

	private postSessions(): void {
		if (!this.view) return;
		const config = vscode.workspace.getConfiguration("omp");
		const max = Math.max(1, config.get<number>("sessions.maxShown", 300));
		const groupBy = config.get<string>("sessions.groupBy", "date");
		const sortBy = config.get<string>("sessions.sortBy", "modified") === "created" ? "created" : "modified";
		const open = this.tracker.openSessions();
		const folders = vscode.workspace.workspaceFolders ?? [];
		const items: SessionItem[] = [];
		for (const s of workspaceSessions(this.index, open)) {
			const live = open.get(normPath(s.file));
			// Open sessions always show, however old.
			if (items.length >= max && !live) continue;
			// Sessions from a subfolder (worktrees, scratch dirs) show where they ran.
			const folder = folders.find((f) => isWithin(s.cwd, f.uri.fsPath));
			const rel = folder ? path.relative(folder.uri.fsPath, s.cwd) : s.cwd;
			const state = live ? (live.launching ? "launching" : (live.state ?? "idle")) : undefined;
			const item: SessionItem = { file: s.file, id: s.id, title: s.title, detail: rel, time: s[sortBy], cwd: s.cwd, state };
			if (groupBy === "folder") item.folder = folderLabel(folder, rel, folders.length);
			items.push(item);
		}
		// Nothing listed, though there are sessions of other folders.
		const elsewhere = listedFolders().length > 0 && this.index.list().length > 0;
		void this.view.webview.postMessage({ type: "sessions", items, groupBy, elsewhere });
	}

	private open(file: string): void {
		const info = this.index.find(file);
		void this.tracker.open({ sessionFile: file, cwd: info?.cwd });
	}

	dispose(): void {
		clearInterval(this.usageTimer);
		clearInterval(this.tickTimer);
		for (const s of this.subs) s.dispose();
	}
}
