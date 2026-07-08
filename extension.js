const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SESSIONS_DIR, psTree, descendants, readSessionFile } = require('./proc');

// ---------------------------------------------------------------------------
// Terminal Sessions: remember every terminal tab (cwd + what ran in it) and
// reopen it after a restart, like a browser reopening tabs.
//   - claude agents  -> `claude --resume <id>` (session id is read deterministically
//                       from Claude Code's native ~/.claude/sessions/<pid>.json)
//   - running command (dev server, watcher) -> typed WITHOUT Enter on restore
//   - idle/empty     -> just the tab in the same folder
// No polling, no guessing: agent binding is process-tree based.
// ---------------------------------------------------------------------------

const STORE_REL = path.join('.vscode', 'terminal-sessions.json');

let ORDER = 0;
let KEYSEQ = 0;
const nextOrder = () => ORDER++;
const newKey = () => `${Date.now().toString(36)}-${KEYSEQ++}`;

function fallbackCwd() {
  const f = vscode.workspace.workspaceFolders;
  return f && f.length ? f[0].uri.fsPath : os.homedir();
}
function storePath() {
  const f = vscode.workspace.workspaceFolders;
  return f && f.length ? path.join(f[0].uri.fsPath, STORE_REL) : null;
}

// ---- extension state ------------------------------------------------------

function activate(context) {
  /** @type {Map<vscode.Terminal, string>} */ const bind = new Map();      // terminal -> entry key
  /** @type {Map<vscode.Terminal, string>} */ const runningCmd = new Map(); // terminal -> live command
  /** @type {Map<vscode.Terminal, string>} */ const cwdCache = new Map();   // terminal -> last known cwd
  let model = { version: 1, terminals: [] };
  let saveTimer = null;

  function load() {
    const p = storePath();
    if (!p) return { version: 1, terminals: [] };
    try {
      const m = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!Array.isArray(m.terminals)) m.terminals = [];
      return m;
    } catch { return { version: 1, terminals: [] }; }
  }
  function save() {
    const p = storePath();
    if (!p) return;
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const out = { version: 1, terminals: [...model.terminals].sort((a, b) => a.order - b.order) };
      fs.writeFileSync(p, JSON.stringify(out, null, 2) + '\n', 'utf8');
    } catch (e) { console.error('terminal-sessions: save failed', e); }
  }
  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 400);
  }

  function siCwd(si) {
    if (!si || !si.cwd) return null;
    return typeof si.cwd === 'string' ? si.cwd : si.cwd.fsPath;
  }

  async function snapshot(t, children) {
    let shellPid;
    try { shellPid = await t.processId; } catch { shellPid = undefined; }
    let agent = null;
    if (shellPid) {
      for (const pid of descendants(children, shellPid)) {
        const s = readSessionFile(pid);
        if (s) { agent = s; break; }
      }
    }
    const liveCwd = siCwd(t.shellIntegration) || cwdCache.get(t);
    const name = t.name || null;
    if (agent) {
      return { kind: 'agent', harness: 'claude', sessionId: agent.sessionId,
               cwd: agent.cwd || liveCwd || fallbackCwd(), command: null, name };
    }
    const cwd = liveCwd || fallbackCwd();
    const cmd = runningCmd.get(t);
    if (cmd) return { kind: 'command', harness: null, sessionId: null, cwd, command: cmd, name };
    return { kind: 'empty', harness: null, sessionId: null, cwd, command: null, name };
  }

  function upsert(t, snap) {
    let key = bind.get(t);
    let e = key && model.terminals.find((x) => x.key === key);
    if (!e) {
      key = newKey(); bind.set(t, key);
      e = { key, order: nextOrder() };
      model.terminals.push(e);
    }
    Object.assign(e, snap, { key, order: e.order });
    scheduleSave();
  }

  async function refresh(t) { const c = await psTree(); upsert(t, await snapshot(t, c)); }
  async function refreshAll() {
    const c = await psTree();
    for (const t of vscode.window.terminals) upsert(t, await snapshot(t, c));
  }

  // ---- restore ------------------------------------------------------------
  //
  // On a full quit / reboot VS Code itself revives the terminal TABS (order,
  // title and cwd are persisted on disk) but as EMPTY shells — the agent or
  // command that was inside is dead. So we do NOT create new tabs; we REFILL the
  // revived empty ones. On a window reload the processes survive (a live claude
  // is detectable), so we do nothing.

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));

  function logLine(msg) {
    const p = storePath(); if (!p) return;
    try { fs.appendFileSync(path.join(path.dirname(p), 'terminal-sessions.log'), `${new Date().toISOString()} ${msg}\n`); } catch { /* ignore */ }
  }

  function runInto(t, e) {
    t.show(false);
    if (e.kind === 'agent' && e.sessionId) t.sendText(`claude --resume ${e.sessionId}`, true);
    else if (e.kind === 'command' && e.command) t.sendText(e.command, false); // typed, NOT executed
  }
  function createFor(e) {
    const t = vscode.window.createTerminal({ name: e.name || undefined, cwd: e.cwd || undefined });
    bind.set(t, newKey());
    model.terminals.push({ ...e, key: bind.get(t), order: nextOrder() });
    runInto(t, e);
  }

  // Wait until VS Code has finished reviving tabs (terminal count stops changing).
  async function waitStable() {
    let last = -1, stable = 0;
    for (let i = 0; i < 20 && stable < 900; i++) {
      await delay(300);
      const n = vscode.window.terminals.length;
      if (n === last) stable += 300; else { last = n; stable = 0; }
    }
  }

  // Snapshot every current terminal once and adopt them into the model.
  async function classify() {
    const c = await psTree();
    const info = [];
    for (const t of vscode.window.terminals) {
      const snap = await snapshot(t, c);
      upsert(t, snap);
      info.push({ t, snap });
    }
    const reload = info.some((x) => x.snap.kind === 'agent'); // a live claude => processes survived
    return { info, reload };
  }

  // Pour saved entries into revived empty tabs (by order); create a tab only if
  // none is left (e.g. a reboot that cleared the panel).
  function refill(saved, info) {
    const pool = info.map((x) => x.t);
    const used = new Set();
    for (const e of saved) {
      const target = pool.find((t) => !used.has(t));
      if (target) {
        used.add(target);
        const key = bind.get(target);
        const ex = key && model.terminals.find((x) => x.key === key);
        if (ex) Object.assign(ex, e, { key: ex.key, order: ex.order });
        logLine(`refill -> ${e.kind} ${e.sessionId || e.command || ''}`);
        runInto(target, e);
      } else {
        logLine(`create -> ${e.kind} ${e.sessionId || e.command || ''}`);
        createFor(e);
      }
    }
    save();
  }

  // ---- lifecycle ----------------------------------------------------------

  async function startup() {
    const saved = load().terminals.slice().sort((a, b) => (a.order || 0) - (b.order || 0));
    await waitStable();
    const { info, reload } = await classify();
    logLine(`startup: saved=${saved.length} current=${info.length} reload=${reload}`);
    for (const { snap } of info) logLine(`  tab name=${JSON.stringify(snap.name)} kind=${snap.kind} cwd=${snap.cwd}`);

    if (!saved.length || reload) { save(); return; }

    const mode = vscode.workspace.getConfiguration('terminalSessions').get('restoreOnStartup', 'prompt');
    if (mode === 'off') { save(); return; }
    if (mode === 'prompt') {
      const pick = await vscode.window.showInformationMessage(
        `Restore ${saved.length} terminal tab(s) from your last session?`, 'Restore', 'Not now');
      if (pick !== 'Restore') { save(); return; }
    }
    refill(saved, info);
  }

  // ---- events -------------------------------------------------------------

  context.subscriptions.push(
    vscode.window.onDidOpenTerminal(async (t) => { if (!bind.has(t)) await refresh(t); }),
    vscode.window.onDidCloseTerminal((t) => {
      const key = bind.get(t); bind.delete(t); runningCmd.delete(t); cwdCache.delete(t);
      if (key) { model.terminals = model.terminals.filter((x) => x.key !== key); scheduleSave(); }
    })
  );
  if (vscode.window.onDidChangeTerminalShellIntegration) {
    context.subscriptions.push(vscode.window.onDidChangeTerminalShellIntegration(async (e) => {
      const c = siCwd(e.shellIntegration); if (c) cwdCache.set(e.terminal, c);
      await refresh(e.terminal);
    }));
  }
  if (vscode.window.onDidStartTerminalShellExecution) {
    context.subscriptions.push(vscode.window.onDidStartTerminalShellExecution(async (e) => {
      const cmd = e.execution && e.execution.commandLine && e.execution.commandLine.value;
      if (cmd) runningCmd.set(e.terminal, cmd);
      const c = siCwd(e.shellIntegration); if (c) cwdCache.set(e.terminal, c);
      await refresh(e.terminal);
    }));
  }
  if (vscode.window.onDidEndTerminalShellExecution) {
    context.subscriptions.push(vscode.window.onDidEndTerminalShellExecution(async (e) => {
      runningCmd.delete(e.terminal);
      await refresh(e.terminal);
    }));
  }

  // Watch Claude's session registry: an agent appearing/exiting flips a tab's kind.
  let watchTimer = null;
  try {
    const watcher = fs.watch(SESSIONS_DIR, { persistent: false }, () => {
      if (watchTimer) clearTimeout(watchTimer);
      watchTimer = setTimeout(() => { refreshAll().catch(() => {}); }, 500);
    });
    context.subscriptions.push({ dispose: () => { watcher.close(); if (watchTimer) clearTimeout(watchTimer); } });
  } catch { /* sessions dir may not exist yet */ }

  // ---- commands -----------------------------------------------------------

  context.subscriptions.push(
    vscode.commands.registerCommand('terminalSessions.restoreAll', async () => {
      const saved = load().terminals.slice().sort((a, b) => (a.order || 0) - (b.order || 0));
      if (!saved.length) { vscode.window.showInformationMessage('Terminal Sessions: nothing saved.'); return; }
      const { info } = await classify();
      refill(saved, info);
    }),
    vscode.commands.registerCommand('terminalSessions.openJson', async () => {
      const p = storePath();
      if (!p) { vscode.window.showWarningMessage('Open a folder first.'); return; }
      if (!fs.existsSync(p)) save();
      const doc = await vscode.workspace.openTextDocument(p);
      vscode.window.showTextDocument(doc);
    }),
    vscode.commands.registerCommand('terminalSessions.forget', async () => {
      const pick = await vscode.window.showWarningMessage(
        'Forget all saved terminal sessions for this workspace?', { modal: true }, 'Forget');
      if (pick !== 'Forget') return;
      // Drop everything, then re-adopt only what is currently open.
      model = { version: 1, terminals: [] };
      bind.clear();
      const c = await psTree();
      for (const t of vscode.window.terminals) upsert(t, await snapshot(t, c));
      save();
    })
  );

  startup().catch((e) => console.error('terminal-sessions: startup failed', e));
}

function deactivate() {}

module.exports = { activate, deactivate };
