'use strict';
// The app was first published under the working name "Spark". Its data folder was named after it,
// so a copy installed back then has its settings, chats, sign-ins and installed agents in a folder
// called Spark. This moves them into the folder the app uses now, once, so nothing is lost.

const fs = require('fs');
const path = require('path');

const MARK = '.moving-to-tgthr';

function moveOldData(newDir) {
  try {
    const old = path.join(path.dirname(newDir), 'Spark');
    if (path.basename(newDir) === 'Spark' || !fs.existsSync(old)) return false;
    // Only a folder that is ours: other programs are called Spark too. Ours holds its settings file.
    const ours = fs.existsSync(path.join(old, 'state.json')) || fs.existsSync(path.join(old, 'state.json.bak'));
    const unfinished = fs.existsSync(path.join(old, MARK)); // an earlier move left something behind
    if (!unfinished && (!ours || fs.existsSync(path.join(newDir, 'state.json')))) return false;
    if (!unfinished && !fs.existsSync(newDir)) {
      try { fs.renameSync(old, newDir); return true; } catch { /* something still has it open: move it piece by piece */ }
    }
    fs.mkdirSync(newDir, { recursive: true });
    try { fs.writeFileSync(path.join(old, MARK), ''); } catch { /* without the note a leftover is simply not retried */ }
    let left = 0;
    for (const name of fs.readdirSync(old)) {
      if (name === MARK) continue;
      const from = path.join(old, name);
      const to = path.join(newDir, name);
      if (fs.existsSync(to)) {
        // Already there. The installed agents can always be fetched again, so the old copy (about 1 GB) is cleared away.
        if (name === 'agents') { try { fs.rmSync(from, { recursive: true, force: true }); } catch { left++; } }
        continue;
      }
      try { fs.renameSync(from, to); } catch { left++; /* still open somewhere: tried again on the next start */ }
    }
    if (!left) {
      try { fs.rmSync(path.join(old, MARK), { force: true }); } catch { /* harmless */ }
      try { if (!fs.readdirSync(old).length) fs.rmdirSync(old); } catch { /* something else lives there now */ }
    }
    return true;
  } catch { return false; }
}

module.exports = { moveOldData };
