# Brief: Tern as a second renderer for omp sessions

Written 2026-12-20 by the llm-dotfiles session that assessed Tern. You start with no memory of
that conversation; everything you need is here and in the files it names.

## Goal

Users choose how omp-manager shows an omp session:

- **VS Code terminal** (today's behaviour, stays the default). Nothing about this path may regress.
- **Tern** (new, marked experimental): the session draws in a webview through Tern's own renderer,
  so omp shows its native UI (Mermaid, math, diffs, live pages over the Tern Surface Protocol)
  and xterm.js and VS Code's pty host leave the path.

Give the choice as a setting (proposed `omp.renderer`: `terminal` | `tern`, default `terminal`)
plus a way to start one session with the other renderer (for example a "New Session in Tern"
command or a renderer argument on the new-session command). Every feature that works for terminal
sessions today must work for Tern sessions too: sidebar listing and status, focus (including
cross-process focus requests), launch requests from `vscode-launch/`, notifications, restore on
startup, hidePrompts, terminal tab titles.

## Read first

- `memory/MEMORY.md` and `memory/reference_tern-embed-surface.md` (the findings this brief builds on).
- The rest of this repo's memory that touches launching, restore, focus and webviews:
  `project_launch-requests.md`, `project_focus-requests.md`, `reference_vscode-editor-terminal-spawn.md`
  (it has the CDP smoke-test recipe), `reference_webview-default-styles.md`,
  `feedback_e2e-before-push.md`, `feedback_publish-every-version.md`, `project_marketplace-release.md`.
- Tern source, shallow clone of `stencil-hq/tern` main (02e75c1, 2026-12-20) at `C:\tmp\tern-src`:
  - `app/tern/src/web/embed.rs`: `mountSurface(canvas, options)` and the `TernSurface` methods
    (`feedRaw`, `onWrite`, `onResize`, `onOpenUrl`, `setTheme`, `setFontSize`, `fontUrl`,
    `openFind`, `scrollToBottom`, `focus`, `unmount`).
  - `app/tern-web/src/lib.rs` (usage example) and `app/tern-web/index.html` (how the page loads
    the wasm and checks WebGPU).
  - `docs/src/protocol/handshake.md`: how omp detects Tern (`TERM_PROGRAM=tern` plus the `hello`
    query, answered by the surface through `onWrite`).

## What the code does today (from a read-only map of this repo)

- Launch: `src/tracker.ts` `launch()` (around line 315) calls `vscode.window.createTerminal`
  (around 341-356) with `shellPath` = omp, the hook args and env `OMP_VSCODE_TERMINAL=<uuid>`.
- Identity: the bundled hook (omp-session-core) writes `<agentDir>/vscode-terminals/<key>.json`;
  `applyMapFile()` (around 470) maps records to terminals by key via `terminal.creationOptions.env`
  (around 137-139); shell-started omp is adopted by `processId` against pid, ppid, launcherPpid
  (around 450 and 492).
- Focus: `terminal.show()` (tracker.ts around 266, `src/focusRequests.ts` around 113);
  `workbench.action.terminal.moveToEditor` (tracker.ts around 269).
- Notifications use `tabGroups` and `TabInputTerminal` (`src/extension.ts`).
- The only webview is the sidebar view in `src/views.ts` (CSP `default-src 'none'`, inline assets).

Line numbers are approximate; read the code.

## Design to start from (change it where evidence says so)

- **One session-host abstraction** in the tracker with two implementations: the existing
  terminal host and a Tern host. The tracker's matching, restore and focus logic go through it.
  No second copy of the tracker logic.
- **Tern host:** the extension owns the pty and opens a `WebviewPanel` that mounts the surface.
  Spawn omp with the same args and env as today (hook, `OMP_VSCODE_TERMINAL`, `omp.env`), plus
  `TERM_PROGRAM=tern`, `TERM_PROGRAM_VERSION` and `COLORTERM=truecolor`. Relay bytes with
  `postMessage` both ways, batched. `onResize` resizes the pty.
- **pty:** options, decide with evidence:
  1. VS Code's own node-pty, loaded from `vscode.env.appRoot` (built for VS Code's Electron, so no
     ABI work; not a public API, path may be `node_modules` or `node_modules.asar`).
  2. node-pty prebuilds shipped per platform.
  3. A helper process that owns the pty (could also keep omp alive across a window reload).
  Start with 1 unless it fails. If the pty cannot load, fall back to the terminal renderer with a
  clear message.
- **Assets:** the extension is on the Marketplace; do not put the 108 MB wasm in the VSIX.
  Download `stencil_tern_web_bg.wasm` and `stencil_tern_web.js` on first Tern use from
  `https://build.stencil.so/web/tern/<version>/` into `context.globalStorageUri`, check them
  against SHA-256 values pinned in the source, then load them with `asWebviewUri`. 0.9.60 has
  both files; 1.0.0 returns 404 for them. Check newer versions before pinning. Show progress.
- **Webview:** CSP with `'wasm-unsafe-eval'`, `localResourceRoots` on the asset folder,
  `retainContextWhenHidden: true` (a hidden panel otherwise loses its canvas). Measure memory per
  Tern session; each panel loads its own wasm instance.
- **Keys:** VS Code's webview wrapper (`out/vs/workbench/contrib/webview/browser/pre/index.html`
  in the VS Code install, `handleInnerKeydown`) calls preventDefault on undo/redo, print, find,
  save and copy/paste/cut, and forwards every keydown to the workbench from a bubble listener on
  the content window. Without a key layer, Ctrl+C copies instead of reaching omp and Ctrl+P opens
  Quick Open as well as reaching omp. Stop propagation below the window and forward only an
  allowlist of chords to VS Code (the idea of `terminal.integrated.commandsToSkipShell`).
- **Clipboard:** text paste and image paste (omp accepts pasted images) must work.
- **Links:** `onOpenUrl` to `vscode.env.openExternal`, and file paths to the editor.
- **Theme:** map `window.activeColorTheme.kind` to `setTheme` and follow changes.
- **Fonts:** omp uses Nerd Font glyphs (`symbolPreset: nerd`). Check whether Tern's built-in fonts
  cover them (`lib/fonts-symbols` in the Tern clone); otherwise use `fontUrl`.
- **Restore:** a `WebviewPanelSerializer` for the Tern view type. After a window reload the pty is
  gone, so resume through the existing restore path (`omp --resume`), respecting
  `omp.restoreOnStartup`.
- **Failure:** if WebGPU has no adapter or the wasm fails, the panel says so and offers to reopen
  the session in a VS Code terminal (resume).
- **Location:** `omp.terminalLocation` has `editor` and panel values. A panel-area Tern session
  would need a `WebviewView`; if v1 supports only the editor area, say so in the setting text.

## Phases

1. **Probe first, throwaway.** In an Extension Development Host: a webview that reports
   `isSecureContext`, `navigator.gpu` and `requestAdapter()`, mounts the 0.9.60 surface, and runs
   a real omp through a pty with `TERM_PROGRAM=tern`. Confirm omp switches to its native UI. Test
   typing, Ctrl+C, Ctrl+P, Ctrl+V, resize and IME. If WebGPU has no adapter in a webview, stop and
   tell the user before building anything; the fallback route is launching sessions into a
   native Tern window with `tern run`.
2. **Build** on a feature branch or worktree: the abstraction, the Tern host, the setting and
   command, assets, keys, clipboard, links, theme, restore, failure path.
3. **Verify:** unit tests for pure logic (host selection, key allowlist, asset checks); an e2e
   smoke in a dev VS Code for both renderers (launch, focus, restore, notification). Confirm the
   terminal path still behaves exactly as before.
4. **Ship** per this repo's conventions: README and CHANGELOG in user terms, settings
   descriptions, memory entries for what you learn, version bump and release per the memory
   notes above.

## Rules for this work

- Default stays `terminal`. Tern is opt-in and labelled experimental.
- Extension UI (settings, commands, panel chrome, error states) uses native VS Code UI: codicons
  and `--vscode-*` theme variables. The Tern canvas draws Tern's own UI.
- Start every helper or child process hidden (`windowsHide: true`); no console windows.
- When running node-pty from omp's bash tool, unset the omp touch-hook preload first
  (`env -u NODE_OPTIONS -u BUN_OPTIONS ...`); it breaks node-pty with `EBUSY` on Windows.
- Commit per logical unit. Merge to master only behind a green gate.
- Ask the user in chat or with a plain `ask` form (radio buttons, recommendation preselected),
  never a swipe-card deck.
