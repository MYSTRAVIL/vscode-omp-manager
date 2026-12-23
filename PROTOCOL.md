# Request files

How another program on the same machine asks [OMP Session Manager](README.md) to start omp in a VS Code window, or to bring a session to the front. Users of the extension do not need this.

## Launch requests

Another program on the same machine (the requester) can ask VS Code to start omp in a project folder. omp-remote uses this to open sessions started on the phone. Every local window takes part; remote windows (SSH, WSL, containers) do not.

All files live in the omp agent directory (`omp.agentDir`, else `PI_CODING_AGENT_DIR`, else `~/.omp/agent`). Every JSON write is atomic: write `<name>.<pid>.tmp`, then rename it. Readers ignore other names.

| File | Written by | Purpose |
| --- | --- | --- |
| `vscode-launch-handler.json` | this extension, in every local window on activation | Says a handler is installed, how to open a new window, and which focus requests it takes |
| `vscode-launch/<id>.json` | the requester | One launch request |
| `vscode-launch/<id>.claim` | whoever takes the request | Exclusive lock |
| `vscode-launch/<key>.ended` | the requester, inside omp | Says the requester ended the session in terminal `<key>` |

The handler file:

```json
{
  "v": 1,
  "extension": "mystravil.omp-manager",
  "version": "0.5.0",
  "launcher": "C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe",
  "focusRequests": 1,
  "updatedAt": 1794700000000
}
```

Run `<launcher> --new-window <folder>` directly, with no shell, to open a folder in a new window of the same VS Code install. On Windows `launcher` is the GUI executable, never `bin\code.cmd`, because cmd.exe would parse the folder path. Elsewhere it is the install's `bin/code` script.

`focusRequests` is the version of [focus request](#focus-requests) this extension takes. Handlers older than 0.5.0 leave the field out.

A request:

```json
{
  "v": 1,
  "id": "5b0c9e1e-7f0a-4d3c-9a43-0d2f6c1b8e77",
  "requester": "omp-remote",
  "cwd": "C:\\Users\\me\\Projects\\app",
  "args": ["--model", "anthropic/claude-sonnet-5"],
  "env": { "OMP_REMOTE_SPAWN_ID": "k3j" },
  "newWindow": false,
  "createdAt": 1794700000000,
  "expiresAt": 1794700001500
}
```

`id` matches `^[A-Za-z0-9-]{8,64}$` and equals the file name. `args` are omp arguments without the executable. `env` is added to the terminal's environment. `newWindow` is `true` only when the requester opened a new window for this request.

A window takes a request when it is valid, has not reached `expiresAt`, has no claim yet, and its `cwd` is exactly one of the window's folders. A parent or child folder does not count; paths compare case-insensitively on Windows. The window takes it by creating `<id>.claim` exclusively, with `{ "by": "omp-manager", "pid": <number>, "at": <ms> }`, then starts omp:

- arguments: `-e <hook>`, then the request's `args`. `omp.extraArgs` is skipped, so its `--model` cannot override the request's.
- environment: `omp.env`, then the request's `env`.
- location: `omp.terminalLocation`, focused, because VS Code starts no process for an editor terminal until its tab is laid out.

The window leaves the request and the claim in place; the requester deletes them. Activation deletes requests that expired over an hour ago with their claims, and leftover claims, `.tmp` files and end markers of that age.

When no window claims a request in time, the requester can claim it itself, run the launcher for `cwd`, and write a second request with `newWindow: true` for the new window to claim. That window is marked as opened for a launch request. A window that was already open is never marked, and a reload forgets the mark.

A marked window closes when the requester ends its last omp session, unless `omp.closeLaunchedWindow` is off. To say so, the requester writes the end marker `vscode-launch/<key>.ended` from inside omp just before it ends the session. `<key>` is the terminal's `OMP_VSCODE_TERMINAL` environment variable. The file's existence is the signal; its content, `{ "v": 1, "at": <ms> }`, is informational. When an omp terminal closes, its window deletes that terminal's marker. Ending or closing a session in VS Code, with `/exit`, Ctrl+C, or the tab's close button, writes no marker, so the window stays open. VS Code still asks about unsaved files. A Tern session that exits with an error keeps its tab, so the window stays until you close that tab.

## Focus requests

Another program on the same machine (the requester) can ask VS Code to bring the terminal of an omp session to the front, for example when you double-click that session in a dashboard. Every local window takes part; remote windows do not. The files sit beside the launch request files and are written the same way.

| File | Written by | Purpose |
| --- | --- | --- |
| `vscode-focus/<id>.json` | the requester | One focus request |
| `vscode-focus/<id>.claim` | the window that takes the request | Exclusive lock |

A requester asks only when the handler file has `"focusRequests": 1` and a record in `<agentDir>/vscode-terminals/` (see [How it works](README.md#how-it-works)) has the session's `sessionId` or `pid`. That record means the session runs in a VS Code terminal.

A request:

```json
{
  "v": 1,
  "id": "c1b8e775-b0c9-4e1e-8f0a-4d3c9a430d2f",
  "requester": "my-dashboard",
  "sessionId": "01a1a08a-9539-7185-8d1d-27be486a41d9",
  "pid": 12345,
  "createdAt": 1794700000000,
  "expiresAt": 1794700002000
}
```

`id` matches `^[A-Za-z0-9-]{8,64}$` and equals the file name. `sessionId` is the omp session id and `pid` is the id of the omp process that runs it.

A window takes a request when it is valid, has not reached `expiresAt`, has no claim yet, and has an open omp terminal whose session id is `sessionId` or whose omp process id is `pid`. It takes it by creating `<id>.claim` exclusively, with the same content as for a launch request, then shows that terminal and gives it the keyboard focus.

A window that does not have the operating system's focus also raises itself. It runs the handler file's `launcher` with its workspace as the only argument, detached and with no shell: the saved `.code-workspace` file, else the first local folder. Asked to open a workspace that a window already has open, VS Code brings that window to the front and restores it when minimized. `window.openFoldersInNewWindow` does not change that, because VS Code looks for an open window before it consults the setting. A window with no workspace on disk, an empty window or one with an untitled workspace, cannot raise itself. It still shows the terminal.

The requester deletes the request and the claim once it sees the claim, or once the request has expired. No claim means that no open window runs the session: its terminal is not in VS Code, or its window has not restarted its extension host since the extension was updated.

Windows lets a process take the foreground only after the user's input, or after a process that has it allows another. Otherwise VS Code flashes the taskbar button instead of raising the window. A requester that the user has just clicked can call `AllowSetForegroundWindow(ASFW_ANY)` before it writes the request.

The launcher finds the running VS Code through its default user data directory, or the `data` folder of a portable install. A VS Code started with its own `--user-data-dir` cannot be raised this way: the launcher would reach the default instance instead.

Activation deletes requests that expired over an hour ago with their claims, and leftover claims and `.tmp` files of that age.
