# OMP Session Manager

A VS Code sidebar for [Oh My Pi](https://github.com/can1357/oh-my-pi) (`omp`), the terminal coding agent.

<img src="media/screenshot.png" alt="The OMP sidebar: usage meters for Claude and Codex with a row for each Claude account and the saved resets, and the session list grouped by Open, Today, and Yesterday" width="340">

- **Usage limits.** Shows the output of `omp usage`: a meter for each limit, how far usage is under or over an even pace or when the limit runs out, and the time of the reset. With two or more accounts of one provider, the meter counts them together and each account has a row under it with its own pace, such as `−20` for 20 points under it; the dot marks the account in use. Click a limit to fold it to one line. Lists your saved resets and when they expire. Optional status bar item and a warning when a limit gets close.
- **Session history.** Lists your omp sessions for the current workspace, or all of them, grouped by date or folder. Groups collapse, and a folder group's `+` starts a new session there. Click a session to resume it.
- **Tern sessions (experimental).** Opt in, and omp draws its native interface in an editor tab with [Tern](https://github.com/stencil-hq/tern)'s renderer: Mermaid diagrams, math, diffs and live pages instead of terminal text. See [Tern sessions](#tern-sessions-experimental).
- **Live status.** Each open session shows whether it is idle, working, or waiting on your answer. Notifies you, in VS Code or through the OS, when a background session finishes or asks a question.
- **Restore on startup.** Reopens the omp sessions that were open when VS Code closed, in the same tab order. Can ask first.
- **Context menu.** Open in editor, panel, Tern or terminal, copy the session id or file path, reveal the session file, delete a closed session.
- **[Launch requests](PROTOCOL.md#launch-requests).** Another program on the same machine, such as [omp-remote](https://github.com/MYSTRAVIL/omp-remote), can start omp in the window that has the project open, or in a new window.
- **[Focus requests](PROTOCOL.md#focus-requests).** Another program on the same machine, such as a dashboard of your sessions, can bring a session to the front: the window that runs it shows the session's tab and raises itself.

## Requirements

- VS Code 1.90 or later.
- `omp` on your `PATH`, or its absolute path in `omp.executable`.

## Install

Search for **OMP Session Manager** in the Extensions view, or install it from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=mystravil.omp-manager).

Each [GitHub release](https://github.com/MYSTRAVIL/vscode-omp-manager/releases) also has the `.vsix`. Install it with `code --install-extension omp-manager-<version>.vsix`.

## How it works

The extension launches every omp with `-e <extension>/out/hook/vscode-session-restore.js`. That omp extension, built on [omp-session-core](https://github.com/MYSTRAVIL/omp-session-core), writes a small record to `<agentDir>/vscode-terminals/` when a session starts or switches, and when the agent starts working, stops, asks a question, waits on a tool approval, or opens a plan review. The sidebar reads those records to map terminals to sessions and to show status.

To get status and restore for omp started by hand in a VS Code shell terminal, copy `out/hook/vscode-session-restore.js` from the extension's folder (`~/.vscode/extensions/mystravil.omp-manager-<version>/`) into your omp extensions directory (`~/.omp/agent/extensions/`). Copy it again after you update the extension. Loading it twice is harmless.

Tab titles come from omp itself. Set `terminal.integrated.tabs.title` to include `${sequence}` to see them; the default shows only `omp`.

The `OMP` output channel logs each launch with timings: terminal created, process started, and omp's first report. Check it when a session is slow to open.

## Tern sessions (experimental)

Set `omp.renderer` to `tern`, or run **OMP: New Session in Tern** for one session, and omp opens in an editor tab drawn by Tern's renderer instead of a VS Code terminal. omp then shows its native interface: Mermaid diagrams, math, diffs, images and live pages. The sidebar, status, notifications, restore, launch and focus requests work as for terminal sessions. **OMP: New Session in Terminal** and the session context menu's **Open in Terminal** open one session the other way.

- **First use downloads Tern's renderer**, about 120 MB, from Tern's release server into VS Code's storage for this extension. omp-manager checks the files against hashes pinned in the extension, so it only runs the Tern build it was tested with.
- **It needs WebGPU.** Without a graphics adapter, for example over a remote desktop or with GPU acceleration turned off, the tab says so and offers to reopen the session in a VS Code terminal.
- **A graphics driver reset does not end a session.** The tab loads Tern again and omp goes on. When VS Code's graphics stay broken after the reset, the tab offers **Restart VS Code's Graphics**: every VS Code window redraws once, and nothing in them ends.
- **Each tab costs memory:** about 340 MB for the first and 100 MB or more for each further one, plus GPU memory.
- **Editor area only.** Tern sessions ignore `omp.terminalLocation`; **Open in Panel** always opens a terminal.
- **Closing the tab ends its omp**, without asking. Reloading the window ends it too, and restore opens it again with `--resume`, as for a terminal.
- **Keys go to omp**, including `Ctrl+P` and `Ctrl+W`. `Ctrl+C` copies when text is selected in the tab and goes to omp when nothing is; `Ctrl+Shift+C` always copies. Tern keeps the selection after a copy; a click in the tab clears it. The keys in `omp.tern.vscodeKeys` go to VS Code instead: by default the Command Palette, tab switching, the side bar views and this extension's `Ctrl+Alt+O` keys. `Ctrl+V` pastes text; with a picture on the clipboard, omp attaches the picture. `Shift+Enter` starts a new line in the prompt.
- **omp runs with mouse tracking off** in a Tern tab, whatever `tui.mouse` says in your omp config, so the mouse wheel scrolls the tab. Clicks on omp's cards and links still work: Tern hands them to omp itself. omp-manager passes this as a `--config` overlay file in its storage folder, and only to Tern sessions; terminal sessions keep your setting.
- **The chat is a reading column** about 880 pixels wide, centered in the tab, as in Tern. Set `omp.tern.chatWidth` to `full` to use the tab's whole width; open Tern tabs change at once.
- **Choose how the chat looks.** `omp.tern.chatStyle` picks one of Tern's three styles, `omp.tern.foldWork` groups tool calls under one line, and `omp.tern.foldThinking` folds omp's thoughts. Open Tern tabs change at once.
- **Replies can show files.** An `<iframe>` in a reply plays a local video or sound file, runs a local HTML page, puts two pictures or two videos under a slider, or shows a set of pictures to choose from. omp-manager tells the agent how, so you can ask "show me the clip at 1:23" or "compare these two thumbnails". Pictures show in columns, tables and lists too. Something that plays moves to the corner of the tab when you scroll away. `Esc` gives the keyboard back to omp.
  - **Notes:** the **Note** button (`N`) on a video, sound, comparison or picture stops it and takes a text. `Enter` keeps it with the file, time and frame, and the place you clicked or dragged on the picture. Notes wait in a bar under the chat and go along with your next message. Click the bar to read, change or delete them, or press **Send now**.
  - **Picture sets:** ask "let me choose from looks/*.webp". The arrow keys go through them, and **Pick** (`P`) picks one or several for your next message; press it again to take a pick back. **⤢** (`F`) fills the tab.
  - VS Code plays no AAC sound, which most `.mp4` files have. With [ffmpeg](https://ffmpeg.org) on the `PATH`, omp-manager converts the sound first and keeps the result in the temp folder for a day. Without it the video plays silent and says so.
  - Local files come from a server inside the extension that only this computer reaches, at an address that is random for each file. An HTML page cannot read your other files. Web pages load when you scroll to them, and a site that forbids embedding shows an error.
- Links to web pages open in your browser, and links to files open in the editor.
- Scripts that Tern's built-in fonts lack, such as Chinese, Japanese and Korean, load from Noto fonts on GitHub the first time they appear.

VS Code runs omp for a Tern session itself, with its own pseudoterminal from VS Code's install. On Windows, Tern needs the pseudoconsole that VS Code ships, which keeps Tern's protocol intact.

## Keybindings

| Keys | Command |
| --- | --- |
| `Ctrl+Alt+O` `N` | New Session |
| `Ctrl+Alt+O` `R` | Resume Session |
| `Ctrl+Alt+O` `W` | Focus Next Session Needing Input |

On macOS, use `Cmd` instead of `Ctrl`.

## Settings

### Launch

| Setting | Default | Description |
| --- | --- | --- |
| `omp.executable` | `omp` | omp executable name or absolute path. |
| `omp.agentDir` | empty | omp agent directory. Empty uses `PI_CODING_AGENT_DIR`, then `~/.omp/agent`. |
| `omp.extraArgs` | `[]` | Extra arguments for every omp the extension launches, for example `["--model", "sonnet"]`. |
| `omp.env` | `{}` | Extra environment variables for every omp the extension launches. |
| `omp.newSessionCwd` | `workspaceRoot` | Where New Session starts: `workspaceRoot`, `activeFileFolder`, or `ask`. |
| `omp.renderer` | `terminal` | How sessions show: in a VS Code `terminal`, or in an editor tab drawn by Tern (`tern`, experimental). See [Tern sessions](#tern-sessions-experimental). |
| `omp.terminalLocation` | `editor` | Open terminal sessions in the `editor` area or the `panel`. VS Code starts an editor terminal only once its tab is laid out, so it can appear a moment later than a panel one. Tern sessions always open in the editor area. |
| `omp.tern.vscodeKeys` | Command Palette, tab switching, side bar views, `Ctrl+Alt+O` keys | Keys that go to VS Code instead of omp in a Tern session, in keybinding spelling such as `ctrl+shift+p`. A two-part entry such as `ctrl+k ctrl+s` sends the next key to VS Code too. |
| `omp.tern.chatWidth` | `reading` | How wide omp's chat is in a Tern session: Tern's `reading` column, about 880 pixels, or the tab's `full` width. |
| `omp.tern.chatStyle` | `reader` | How omp's chat looks in a Tern session: `reader`, a conversation to read; `spine`, a timeline with every message and tool call as a point on one line; or `console`, omp's terminal look, which has its own width. |
| `omp.tern.foldWork` | `true` | Group omp's tool calls and thoughts in a Tern session under one "Worked for …" line, with one row per step. `false` shows each tool call on its own. |
| `omp.tern.foldThinking` | `false` | Fold each of omp's thoughts in a Tern session to a "Thought for 5s" row that opens with a click. `false` shows them in full. |
| `omp.terminalIcon` | `sparkle` | Codicon id for omp terminal tabs. |
| `omp.terminalColor` | empty | Theme color id for omp terminal tabs, for example `terminal.ansiMagenta`. |
| `omp.restoreOnStartup` | `always` | Reopen the sessions that were open when VS Code closed: `always`, `ask`, or `never`. |
| `omp.restoreContinuesTurns` | `false` | Restore with `omp --restore` instead of `--resume`, so a turn that VS Code closing or crashing cut off goes on, with its subagents. Needs omp 18.10.3 or later. |
| `omp.focusOnStartup` | `false` | Open the OMP sidebar at startup instead of the last active view, such as Explorer. |
| `omp.closeLaunchedWindow` | `true` | Close a window that was opened for a [launch request](PROTOCOL.md#launch-requests), such as a session started on the phone through omp-remote, when the requester ends its last omp session. Ending a session in VS Code keeps the window open. Other windows never close. |

### Usage

| Setting | Default | Description |
| --- | --- | --- |
| `omp.usage.refreshMinutes` | `5` | Refresh interval while the sidebar or status bar item shows usage. |
| `omp.usage.layout` | `limits` | What the view lists first: `limits`, one meter per limit with a row for each account, or `accounts`, one section per account with all its limits. |
| `omp.usage.warnPercent` | `80` | Percent at which a meter turns to the warning color. A limit that will run out before its reset turns to it sooner. |
| `omp.usage.providers` | `[]` | Providers to show. Empty shows all. |
| `omp.usage.resetDisplay` | `both` | Show the reset as a `countdown`, the local `time`, or `both`. A narrow sidebar leaves the countdown out of the account rows. |
| `omp.usage.showPace` | `true` | Mark the even-pace point on each meter and say how far usage is under or over it. Off, only a limit that runs out or is used up says so. |
| `omp.usage.accountNames` | `{}` | Your own names for accounts, keyed by the email `omp usage` lists, such as `{ "me@example.com": "work" }`. Without a name, an account goes by its plan, and by the part of its email before the @ when two accounts share a plan. Names can also be in `usage-names.json` in omp's agent directory (`~/.omp/agent`), in the same form; this setting wins. |
| `omp.usage.statusBar` | `false` | Show the most-used limit in the status bar. |
| `omp.usage.notifyOnWarn` | `true` | Notify once per reset window when a limit reaches the warn percent. Readings older than 15 minutes do not notify. |

### Sessions

| Setting | Default | Description |
| --- | --- | --- |
| `omp.sessions.scope` | `workspace` | List sessions from the open workspace, or `all`. The workspace includes the same folders in other git worktrees of their repositories, as omp's resume picker does. |
| `omp.sessions.maxShown` | `300` | Most sessions listed. Open sessions always show. |
| `omp.sessions.showEmpty` | `false` | List sessions that have no prompt yet. Open sessions always show. |
| `omp.sessions.hidePrompts` | `[]` | Regular expressions. Sessions whose first prompt matches one are left out of the list and Resume Session, unless they are open. The prompt is matched as the list would show it: on one line, at most 120 characters. Use it for sessions a script starts with the same prompt each time, such as `^RELAY CONTEXT: `. |
| `omp.sessions.sortBy` | `modified` | Sort newest first by `modified` or `created`. |
| `omp.sessions.groupBy` | `date` | Group the list by `date`, by `folder`, or not at all (`none`). Open sessions always come first. |

### Notifications

These are VS Code notifications from this extension, separate from omp's own.

| Setting | Default | Description |
| --- | --- | --- |
| `omp.notify.onFinish` | `true` | Notify when a session finishes while its tab is not in view. |
| `omp.notify.onInput` | `true` | Notify when a session asks a question while its tab is not in view. |
| `omp.notify.minWorkSeconds` | `10` | Skip the finish notification for runs shorter than this. |
| `omp.notify.style` | `vscode` | `vscode`, `system` (OS notification with sound while VS Code is in the background), or `both`. |

## Development

```sh
npm install
npm run watch   # compile on change; press F5 in VS Code to launch an Extension Development Host
npm test        # unit tests with a vscode stub
```

## License

[MIT](LICENSE)
