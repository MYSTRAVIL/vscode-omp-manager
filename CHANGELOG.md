# Changelog

## 0.20.0

- **Notes and picks no longer go into omp's input box.** They wait in a bar under the chat and go along with your next message, also while omp works. Click the bar to read, change or delete them. **Send now** sends them without a message of yours and leaves your draft alone. A command such as `/new` leaves them waiting, and they survive a reload of the window.
- **Take a pick back.** **Pick** becomes **Unpick** on a picture you picked (`P` does both). You can pick several pictures of a set.

## 0.19.0

- **A long chat showed nothing in a Tern tab** after it was restored or resumed. 0.18.3 brought this fault; it is fixed.
- **Write notes on what a reply shows.** A video, a sound, a comparison and a picture have a **Note** button (or press `N`). The clip stops, you type, and `Enter` adds a line to your message, such as `out/clip.mp4 at 1:06.20 (frame 1986): too dark`. Click or drag on the picture first to mark a place. You send the message when you are done. `Enter` without text adds only the file and time, and you go on in the message.
- **Sets of pictures.** A reply can show many pictures in one box, one at a time with a row of small ones. `←` and `→` go through them, and **Pick** (or `P`) writes your choice into the message.
- **⤢** (or `F`) lets a video or picture fill the tab. `Esc` puts it back.

## 0.18.3

- Pictures from your computer show everywhere in a reply of a Tern session: side by side in columns, in tables and lists, and as Markdown pictures (`![](shot.png)`). Until now only a picture on a line of its own showed, and the others were a small label with their name.
- A video gets a box of its own shape. An upright clip no longer sits in a box as wide as the chat, and no video is wider than 720 pixels. The same goes for two pictures or videos under a slider. This needs ffmpeg; without it every video gets a 16:9 box.

## 0.18.2

- The extension starts with the window instead of after all other extensions, so **New session** works seconds sooner. With `omp.focusOnStartup`, the sidebar opens at once and no longer waits until every session is restored.
- A project without sessions shows its empty list at once. Until now it said "Loading…" until the sessions of all other projects were read.
- The session list of a window builds on what the last window read, so a long history no longer slows down each new window.
- A new Tern session is ready much sooner. omp starts together with the tab instead of after it, and Tern's 120 MB renderer is checked once after its download instead of in every window. On a PC with a long history the first tab of a window could stay grey for 10 seconds and more.
- Several Tern sessions come back together instead of one after the other, so nine of them take about 2 seconds instead of 10. The window no longer jumps from tab to tab meanwhile.
- A restored Tern tab loads Tern when you first open it, which takes about half a second. Until then it saves about 200 MB of memory. Its omp runs all the same, and the tab shows all it did.
- Tern loads in about half the time in each tab.
- The OMP log says how long each step of a Tern tab's start took.

## 0.18.1

- A Tern session no longer opens in omp's plain terminal look when the PC is busy. omp waits one second for Tern to answer before it draws, and a slow tab missed that. In a tab from an older version that still looks like a terminal, `/restart` brings Tern's interface back.

## 0.18.0

- Replies in a Tern session can show local files: video and sound with a player, HTML pages that run, and two pictures or two videos under a slider or side by side. Ask omp to show you a clip at 1:23, or to compare two thumbnails. A clip can open at a moment or play only a part.
- A video or sound file that plays moves to the corner of the tab when you scroll away, and back when you return.
- Web pages that omp embeds in a reply show in a Tern session. Until now the box said "Loading…" for good.
- Videos with AAC sound, which VS Code cannot play, get their sound converted when ffmpeg is installed.

## 0.17.1

- After an update, windows you have not reloaded yet keep their Tern version. In 0.17.0 the first Tern session in an updated window removed the old version at once, so the next Tern tab in another window failed to draw. The old version, about 120 MB, now goes 14 days after the update.

## 0.17.0

- Tern sessions use Tern 1.0.7. Long chats no longer freeze or stutter, typed text no longer disappears for a moment while omp is busy, and old messages no longer come back after omp compacted a chat. Wide tables scroll sideways instead of squeezing their text. The first Tern session after the update downloads it, about 125 MB, and removes the old version.
- New setting `omp.tern.chatStyle` for the look of omp's chat in a Tern session: `reader` as before, `spine` for a timeline, or `console` for omp's terminal look.
- New setting `omp.tern.foldWork`. Turn it off to show each tool call on its own instead of one row per step under a "Worked for …" line.
- New setting `omp.tern.foldThinking`. Turn it on to fold each of omp's thoughts to one row that opens with a click.
- A change to any of the three applies to open Tern tabs at once.

## 0.16.0

- A Tern session starts even when its tab does not draw for a while. omp used to wait for the tab, so a session started from another program, such as omp-remote on a phone, could take over a minute or never start. It now starts after 10 seconds without the tab, and the tab shows all of it once it draws.
- **Reopen in VS Code Terminal** works before the first prompt too. Until now omp could end with an error, because the session had no file to resume yet.
- A Tern session comes back by itself after a graphics driver reset. Until now all Tern tabs went blank and stayed so, while omp ran on unseen. A hidden tab comes back when you open it.
- When VS Code finds no graphics adapter after such a reset, a Tern tab offers **Restart VS Code's Graphics**. Every window redraws once and all sessions keep running. The tab also keeps looking for an adapter and draws as soon as there is one.
- `Shift+Enter` starts a new line again in a Tern session after **Developer: Reload Webviews**. Until now it sent the prompt. The session also shows at once, not only after a key.

## 0.15.0

- Each account's row in the usage view shows its own pace beside the percent: `−20` is 20 points under an even pace, `+12` is 12 over. The number turns to the warning color when that account will run out before its reset.
- A limit that gets through to its reset says how far under pace it is, such as "20% under pace", instead of "lasts". The status bar tooltip and the limit warnings do too. "runs out in 16h" and "used up" stay.

## 0.14.1

- A Tern tab that you leave for another tab now tells omp that it lost the focus. Until now omp often kept such a tab as focused, so programs that mark a session as read when you look at it marked it while it was hidden. A new Tern session also knows at once whether it has the focus.

## 0.14.0

- Click a limit in the usage view, such as "Fable week", to fold it to one line with its verdict and percent. Click again to open it. Folded limits are remembered.
- When the readings of all accounts of a limit are old, its total in the `accounts` layout and in the status bar tooltip says how old, and "reset due" once every account is past its reset. Until now it showed no time.

## 0.13.0

- The usage view lists each limit once, such as "Week", with a meter for all accounts of the provider and a compact row for each account under it: its usage, the time until its reset and the reset's local time. The old view, one section per account, is still there: set `omp.usage.layout` to `accounts`.
- Each limit says whether you get through: "lasts", "on pace", "runs out in 16h" or "used up". Hover a meter for the exact pace. A meter also turns to the warning color when the limit will run out before its reset, even below `omp.usage.warnPercent`.
- Saved resets show under the limits, with what each one empties and when it expires. A ↺ next to a limit that is running out or used up means that a saved reset would empty it.
- A dot marks the account that omp is using.
- A reading that omp fetched more than 15 minutes ago is dimmed and shows its age instead of its reset times. A limit whose reset time has passed since the last reading shows "–" and "reset due" instead of the old percent. Neither triggers a warning.
- Limits have plain names: "5 hours", "Week" and "Fable week" instead of "5 Hour", "7 Day" and "7 Day (Fable)". So a limit that already warned can warn once more after the update.
- The meter for several accounts counts a bigger plan for more than a smaller one. Until now it was the plain average.
- 100% shows only when nothing is left.
- Accounts can also get their names from a `usage-names.json` file in omp's agent directory, which other apps that show omp's usage read too. `omp.usage.accountNames` wins over it.
- The status bar item, its tooltip and the limit warnings use the same names, colors and wording as the view.
- `omp.usage.providers` offers `stencil` (omp pass).
- A usage heading keeps the keyboard focus when the view refreshes or you collapse it.

## 0.12.0

- Tern sessions use Tern 1.0.2. The first Tern session after the update downloads it, about 120 MB, and removes the old version.
- Pasting several lines into a Tern session keeps them apart. Until now they arrived as one line.
- A click on a file with a line number in a Tern session, such as `demo.ts:42`, opens the file at that line. Until now nothing happened.
- Tern sessions on Windows start about 3 seconds sooner.
- A new session that you quit before its first prompt no longer shows "omp stopped unexpectedly". If you copied `out/hook/vscode-session-restore.js` into your omp extensions directory, copy it again.

## 0.11.0

- Sessions without a title are listed again. Since omp 19.8.6 the sidebar and Resume Session left out most sessions that `omp -p` or another program started, because omp now writes its system prompt ahead of your first prompt. Open sessions always show, also before their first prompt.
- A session whose omp was killed or crashed no longer stays "working". It counts as closed after at most 15 seconds, and a click resumes it.
- When omp crashes, is killed or exits with an error, VS Code says so, with a **Resume** button.
- An omp started from inside another omp session, for example by an agent, no longer takes over that session's row and its place in the restore list.
- The session list, status, launch requests and focus requests recover when Windows stops telling the extension about file changes. **OMP: Refresh** reads the sessions again, and the first sessions of a new omp install show without a window reload.
- The sessions of your workspace show first, before the rest of a long history is read, and a new session shows within 2 seconds however busy the others are.
- Deleting a session warns when omp cannot say whether another window or terminal runs it, for example with a `.cmd` file as `omp.executable`. Until now it counted as not running.
- A click on a session counts even when the list changes during the click.
- Without omp on your `PATH`, the usage view says so and links to the `omp.executable` setting, instead of showing `spawn omp ENOENT`.
- `omp.focusOnStartup` is now off by default, so VS Code opens on the view you used last. Turn it on to have the OMP sidebar open at every start.
- A question that an extension blocked or whose approval you denied no longer leaves the session as needing input, and an approval still on screen after the agent stopped keeps showing. The hook now runs on omp-session-core 0.1.6. If you copied `out/hook/vscode-session-restore.js` into your omp extensions directory, copy it again.
- The files for launch and focus requests are described in [PROTOCOL.md](https://github.com/MYSTRAVIL/vscode-omp-manager/blob/master/PROTOCOL.md) instead of the README.

## 0.10.1

- `Ctrl+C` in a Tern session copies when text is selected in the tab, as in VS Code's terminal. With nothing selected it goes to omp as before. Until now every `Ctrl+C` went to omp, so with text selected nothing was copied and omp cleared your draft. Tern keeps the selection after a copy, also while you type, so click in the tab before you use `Ctrl+C` for omp again. `Ctrl+Shift+C` still copies.
- `Shift+Enter` and `Ctrl+J` start a new line in omp's prompt in a Tern session. Until now both sent the prompt. Other keys that omp could not tell apart there, such as `Ctrl+Enter` and Enter, now reach it as pressed.
- Switching to a Tern tab puts the cursor in omp's prompt, so you can type at once. Until now letters went nowhere until you clicked into the tab.
- An omp pass account (omp 19.8 and later) heads its meters "omp pass Pro" in the usage view, with one meter per window: "5 Hour" and "Weekly". Until now the heading read "stencil omp pass Pro" and both meters read "omp pass". A limit warning for one window also kept the other window from warning until the first window reset; each window now warns on its own.

## 0.10.0

- New setting `omp.tern.chatWidth`. Set it to `full` and omp's chat in a Tern session uses the tab's whole width instead of Tern's reading column of about 880 pixels, which looks narrow in a wide editor. A change applies to open Tern tabs at once.

## 0.9.1

- The mouse wheel scrolls a Tern session when your omp config turns on `tui.mouse`. Until now omp kept tracking the mouse in a Tern tab, so Tern sent the wheel to omp, which ignored it, and only Shift+wheel scrolled; clicks on omp's cards could fail as well. Tern sessions now run omp with mouse tracking off. Terminal sessions keep your setting.

## 0.9.0

- New, experimental: Tern sessions. Set `omp.renderer` to `tern`, or run **OMP: New Session in Tern**, and omp opens in an editor tab drawn by [Tern](https://github.com/stencil-hq/tern)'s renderer instead of a VS Code terminal, with omp's native interface: Mermaid diagrams, math, diffs, images and live pages. Status, notifications, restore, launch and focus requests work as for terminal sessions, and each restored session comes back the way it was open. The first Tern session downloads Tern's renderer, about 108 MB, and checks it against hashes pinned in the extension. It needs WebGPU; where there is none, the tab offers to reopen the session in a VS Code terminal. The README section "Tern sessions" lists what else differs, such as which keys go to VS Code (`omp.tern.vscodeKeys`). Terminal sessions stay the default and work as before.
- The session context menu has **Open in Tern** and, with `omp.renderer` set to `tern`, **Open in Terminal**. **OMP: New Session in Terminal** starts one session in a terminal whatever `omp.renderer` says.
- A running session that `/move` or `omp mv` (omp 19.5 and later) moves to another directory keeps its status in the sidebar, is restored at its new place, and no longer asks to "Open a fork" of itself when you click it. Until now the hook kept reporting the session's old file and folder. The hook now runs on omp-session-core 0.1.5. If you copied `out/hook/vscode-session-restore.js` into your omp extensions directory, copy it again.
- A session that `/move` or `omp mv` (omp 19.5 and later) moved to another project is restored again when VS Code starts. Until now restore looked for it only at its old path, which no longer exists, and dropped it. omp keeps the session's file name in a move, so the restore now finds it there.

## 0.8.0

- A session opened while the machine is busy no longer stays without status, and VS Code no longer warns that omp has not reported it. Under load, Windows could drop the file change that carries a session's first report; omp-manager now reads every report again when that happens. A new session that was missed this way also was not restored when VS Code restarted.
- VS Code warns about an omp that has not reported its session after a minute instead of 10 seconds, since a busy machine can take longer than 10 seconds to start omp. The warning, which asks you to check that omp can load the hook with `-e`, no longer shows once another omp in the same window has reported.
- Two accounts of one provider no longer collapse together in the usage view, and a limit warning for one account no longer hides the warning for the other. Until now the view told accounts apart by their heading and the warning by provider, and two Claude accounts on one plan share both.
- New setting `omp.usage.accountNames` names your accounts, keyed by the email that `omp usage` lists, such as `{ "me@example.com": "work" }`. A named account heads its meters as "Claude work" instead of by its plan. Two unnamed accounts on the same plan now go by the part of their email before the @ instead of both showing "Claude Max 20x".
- With two or more accounts of one provider, the usage view heads them with a pool, such as "Claude, 2 accounts": one meter per limit for the accounts together, with the mean of their usage, the pace across their windows, and the next reset of any of them. Each account's own pace swings with how omp spreads work across the accounts; the pool's pace shows whether the accounts together last. The status bar tooltip lists the pool too.
- When `omp.executable` points to a `.cmd` or `.bat` file, which Node refuses to start, the usage view shows the error and `OMP: Refresh` tries again, and resuming a session from the sidebar opens it. Until now usage stopped refreshing without an error and a resume from the sidebar failed.

## 0.7.0

- New setting `omp.sessions.hidePrompts`: regular expressions for sessions to leave out of the session list and Resume Session, matched against each session's first prompt. Use it for sessions a script starts with the same prompt each time. Sessions open in a terminal still show. It is empty by default, so the list does not change until you set it.
- A window opened for a launch request closes only when the requester ended its last omp session, such as a session ended from the phone through omp-remote. Ending or closing that session in VS Code, with `/exit`, Ctrl+C, or the tab's close button, keeps the window open. The requester says it ended a session with an end marker, `vscode-launch/<key>.ended`, which the README section "Launch requests" describes.
- omp-manager starts in every window when several VS Code windows open at once. Until now one of them could fail to start with "EPERM, Permission denied" on a file in `~/.omp/agent/vscode-terminals`, which left its sidebar empty.
- On Windows, omp 19.4.2 and later runs an omp you start by hand in a VS Code shell terminal under a launcher process, so the sidebar no longer matched that terminal to its session: no status, no notifications, no restore. The hook now reports the launcher's parent, the shell, and the sidebar matches it. Copy `out/hook/vscode-session-restore.js` into your omp extensions directory again, as the README describes.
- With omp 19.4.3 and later, answering one tool approval no longer clears a second open approval whose tool call has the same id, so the session keeps showing that it needs input. The hook now runs on omp-session-core 0.1.4.

## 0.6.1

- A session reports its status as soon as omp starts, also when another omp extension built on omp-session-core loads first. In 0.6.0 such a session showed no status until its first prompt, and VS Code warned that omp had not reported its session.

## 0.6.0

- The omp hook now runs on [omp-session-core](https://github.com/MYSTRAVIL/omp-session-core), which other omp extensions share, and ships as one bundled file, `out/hook/vscode-session-restore.js`. If you copied `hook/vscode-session-restore.ts` into your omp extensions directory, replace it with that file.
- A session waiting on its background jobs, such as async subagents, shows as idle and notifies "finished", because it takes input meanwhile. It shows as working again when a job's result starts the next turn. Until now it stayed working.
- A session waiting on a tool approval shows as needing input and notifies like a question.
- This release also ships the changes of 0.4.0 and 0.5.0, which were not published. Their sections in this changelog list them.

## 0.5.0

- Focus requests: another program on the same machine, such as a dashboard of your sessions, can bring a session's terminal to the front. The window that runs the session shows the terminal and takes the keyboard focus, and when VS Code is in the background it raises its own window. The handler file announces support with `focusRequests`, and the README section "Focus requests" describes the files.

## 0.4.0

- Launch requests: another program on the same machine, such as omp-remote, can start omp in the window that has the project folder open, or in a new window it opens for the purpose. The README section "Launch requests" describes the files.
- A window opened for a launch request closes when its last omp session ends. Other windows never close. Turn it off with `omp.closeLaunchedWindow`.
- A session waiting on its background jobs shows as idle once the wait ends without a new turn: Esc, `/jobs kill`, or `/clear`. Needs omp 18.21 or later, which reports these to extensions.
- The usage view heads each Claude account with its plan, such as "Claude Max 20x", so accounts on different plans no longer look alike (omp 19 and later).
- Opening an old copy of a session focuses the terminal that runs the copy the conversation moved to. omp 18.13.2 and later resume the newest copy anyway, so a second terminal would run the same conversation.
- Deleting a session that an omp in another window or terminal is running is refused (omp 18.14.1 and later).
- Opening a session that an omp in another window or terminal is running asks first, because omp would fork it into a new session file. Cancel leaves it alone; "Open a fork" resumes it as before (omp 18.14.1 and later).

## 0.3.0

- Session transcripts that are symlinks are listed, as omp lists and resumes them. A link to a transcript that is already listed shows once, and a session folder that is itself a symlink is still skipped.
- The workspace session list also shows sessions from the same folders in the repository's other git worktrees, as omp's resume picker does, so a session moved with `/wt` stays listed.
- `omp.restoreContinuesTurns` (off by default) restores sessions with `omp --restore`, so a turn that VS Code closing or crashing cut off goes on, with its subagents. Sessions opened by hand still use `--resume`. Needs omp 18.10.3 or later.
- A session stays working when omp ends a turn it will continue: a goal or todo continuation, a queued steer, or a wait on its background jobs. These no longer show as idle or notify "finished".
- A session waiting on an interactive plan review shows as needing input and notifies like a question. A question now notifies even when the session was idle, since omp ends the turn before opening the review.
- A π button in the editor tab bar starts a new session. Hide it by right-clicking the tab bar.
- Accounts in the usage view collapse: click an account's header. A collapsed account shows its highest usage, and collapse is remembered.
- The pace marker has dark edges, so it shows on the yellow and red bars too.
- The OMP sidebar opens at startup instead of Explorer. VS Code restores the last active view per workspace, so new windows and folders would otherwise land on Explorer. Turn it off with `omp.focusOnStartup`.
- A session keeps its status when omp moves it to a new file, which omp does when another process holds the transcript, and after a branch.

## 0.2.0

- Usage meters show pacing: a marker where usage would be at an even pace through the window, and how far under or over that pace you are. Toggle with `omp.usage.showPace`.
- Session groups collapse: click a header, or use Left and Right on it. Each header shows its session count, and collapse is remembered. A search shows every match regardless.
- Folder groups have a `+` on hover that starts a session in that folder.
- A resumed session shows a hollow "starting" dot until omp reports, which can take several seconds on a large session.
- An `OMP` output channel logs each launch: terminal created, process started, and omp's first report, with timings.
- Restore waits at most 2s (was 10s) for each terminal's process before opening the next, and the missing-hook warning comes after 10s (was 20s), with a Show Log button.
- The first session scan no longer blocks the extension host; it reads files in chunks, and the resume picker shows a busy bar until it finishes.

## 0.1.1

- Sidebar content uses more of the width: 8px from the left edge, and the right edge lines up with the session list's scrollbar lane.
- The omp hook no longer leaves `.tmp` files behind or drops a status update when Windows blocks a file replace.
- Usage limit warnings are remembered across windows and restarts, so each limit warns once per reset window.

## 0.1.0

First release.

- Sidebar with usage limits from `omp usage`: countdown and local reset time, warning color, optional status bar item and warning notification.
- Session history for the workspace or all sessions, grouped by date or folder, with search and keyboard navigation.
- Live status for open sessions (idle, working, needs input), with VS Code or OS notifications when a background session finishes or asks a question.
- Restore the sessions that were open when VS Code closed, in tab order, with an option to ask first.
- Launch settings: extra arguments, environment variables, start folder, tab icon and color.
- Keybindings for New Session, Resume Session, and Focus Next Session Needing Input.
