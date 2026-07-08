const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

// Pure, vscode-independent helpers so they can be unit-tested against live data.

const SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');

// Map ppid -> [child pids] from a single `ps` snapshot.
function psTree() {
  return new Promise((resolve) => {
    execFile('ps', ['-Ao', 'pid=,ppid='], { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      const children = new Map();
      if (!err && stdout) {
        for (const line of stdout.split('\n')) {
          const m = line.trim().match(/^(\d+)\s+(\d+)$/);
          if (!m) continue;
          const pid = +m[1], ppid = +m[2];
          if (!children.has(ppid)) children.set(ppid, []);
          children.get(ppid).push(pid);
        }
      }
      resolve(children);
    });
  });
}

// All pids in the subtree rooted at `root` (root included).
function descendants(children, root) {
  const out = [root], stack = [root];
  while (stack.length) {
    const p = stack.pop();
    for (const c of children.get(p) || []) { out.push(c); stack.push(c); }
  }
  return out;
}

// Claude Code natively writes ~/.claude/sessions/<pid>.json for each live process.
function readSessionFile(pid) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, `${pid}.json`), 'utf8'));
    if (s && s.sessionId && s.status !== 'exited') return s;
  } catch { /* not a claude pid, or malformed */ }
  return null;
}

module.exports = { SESSIONS_DIR, psTree, descendants, readSessionFile };
