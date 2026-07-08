# Terminal Sessions

A tiny VS Code extension that remembers **every terminal tab** in a workspace and
reopens them after a restart — like a browser reopening tabs. No custom UI: it
uses the native terminal tabs you already have.

For each tab it remembers the folder and what was running. On a full quit / reboot
VS Code itself brings the tab **shells** back (order, title and cwd are persisted on
disk) but empty — whatever was running inside is dead. This extension **refills**
those revived tabs:

| Tab was running | On restore |
|---|---|
| **A Claude agent** | `claude --resume <id>` — the *exact* same conversation |
| **A long-running command** (dev server, watcher, …) | the command is **typed but not executed** — you press Enter |
| **Nothing / a finished command** | left as an empty tab |

It does **not** create duplicate tabs: it pours each saved session back into the
tab VS Code revived. On a **window reload** the processes survive (a live `claude`
is detectable), so the extension does nothing.

## Why the agent resume is exact (no guessing)

Claude Code natively maintains `~/.claude/sessions/<pid>.json` mapping each running
`claude` process to its `sessionId` and `cwd`. The extension finds the `claude`
process living under each terminal's shell (via the process tree) and reads that
file. So even with **many Claude tabs open in the same folder**, each tab resumes
its own conversation. No polling, no "most recent" heuristic.

The nice tab label (e.g. `✳ врач в Белграде`) is restored for free: your existing
`~/.claude/hooks/tab-title.sh` re-applies it on `--resume`.

## Requirements

- **VS Code ≥ 1.93** (stable terminal shell integration API).
- **Terminal shell integration enabled** (`terminal.integrated.shellIntegration.enabled`,
  on by default) — needed to capture cwd and the running command of non-agent tabs.
- **`terminal.integrated.enablePersistentSessions` ON** (the default) — the extension
  relies on VS Code reviving the empty tabs so it can refill them. No setting change
  needed; leave your reload behavior as-is.
- **Claude Code ≥ 2.1.x** writing `~/.claude/sessions/<pid>.json` (native) — for agent resume.

## Storage & diagnostics

Per workspace, in `.vscode/terminal-sessions.json` (git-ignorable). Open it with
**Terminal Sessions: Open Sessions File**. On each startup the extension appends
what it saw and did to `.vscode/terminal-sessions.log` — handy for confirming the
first real quit/reopen cycle.

## Commands

- **Terminal Sessions: Reopen Saved Terminal Tabs** — restore manually.
- **Terminal Sessions: Open Sessions File**.
- **Terminal Sessions: Forget Saved Sessions**.

Setting `terminalSessions.restoreOnStartup`: `prompt` (default) / `auto` / `off`.

## Run / install

Dev (Extension Development Host): open this folder in VS Code and press **F5**.

Install permanently:

```bash
npm i            # only @types/vscode, for IntelliSense
npx @vscode/vsce package
code --install-extension terminal-sessions-0.1.0.vsix
```

## Limitations

- Non-agent capture relies on shell integration; without it a tab reopens empty in
  its folder.
- Terminal **splits/groups** are not restored yet (each tab reopens standalone).
- Agent binding currently supports `claude`; `opencode` / `copilot` can be added
  once their equivalent of `sessions/<pid>.json` is wired.
- Blind re-running of arbitrary commands is intentionally avoided (non-agent
  commands are typed, never auto-executed), so things like `ollama run <big model>`
  or `ssh` never fire on their own.
