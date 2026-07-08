// Verifies the deterministic agent binding against LIVE ~/.claude/sessions data.
// Run: node test.js
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { SESSIONS_DIR, psTree, descendants, readSessionFile } = require('./proc');

function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

(async () => {
  // Collect live claude sessions.
  const live = [];
  for (const f of fs.readdirSync(SESSIONS_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const s = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8'));
      if (s && s.pid && s.sessionId && s.status !== 'exited' && alive(s.pid)) live.push(s);
    } catch { /* skip */ }
  }

  // Parent map from one ps snapshot (simulates: extension has terminal.processId = the shell).
  const parent = new Map();
  for (const l of execFileSync('ps', ['-Ao', 'pid=,ppid=']).toString().split('\n')) {
    const m = l.trim().match(/^(\d+)\s+(\d+)$/);
    if (m) parent.set(+m[1], +m[2]);
  }
  const children = await psTree();

  console.log(`live claude sessions: ${live.length}`);
  const byCwd = {};
  for (const s of live) byCwd[s.cwd] = (byCwd[s.cwd] || 0) + 1;
  const maxSameCwd = Math.max(...Object.values(byCwd));
  console.log(`max sessions sharing one cwd: ${maxSameCwd}  (this is the case heuristics fail)`);

  let pass = 0, fail = 0, ambiguous = 0;
  for (const s of live) {
    const shellPid = parent.get(s.pid);           // == terminal.processId in the extension
    if (!shellPid) { console.log(`  ? ${s.sessionId.slice(0, 8)} no parent`); fail++; continue; }
    // The extension's exact resolution: from the shell pid, scan descendants for a session file.
    const hits = descendants(children, shellPid).map(readSessionFile).filter(Boolean);
    const found = hits[0];
    if (hits.length > 1) ambiguous++;
    if (found && found.sessionId === s.sessionId) pass++;
    else { fail++; console.log(`  FAIL ${s.sessionId.slice(0, 8)} shell=${shellPid} got=${found ? found.sessionId.slice(0, 8) : 'none'}`); }
  }

  console.log(`\nresult: ${pass}/${live.length} resolved correctly, ${fail} failed, ${ambiguous} shells with >1 session file`);
  process.exit(fail === 0 && live.length > 0 ? 0 : 1);
})();
