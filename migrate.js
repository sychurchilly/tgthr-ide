'use strict';
// The app was first published under the working name "Spark". Its data folder was named after it,
// so a copy installed back then has its settings, chats, sign-ins and installed agents in a folder
// called Spark. This moves them into the folder the app uses now, once, so nothing is lost.

const fs = require('fs');
const path = require('path');

function moveOldData(newDir) {
  try {
    const old = path.join(path.dirname(newDir), 'Spark');
    if (path.basename(newDir) === 'Spark' || !fs.existsSync(old) || fs.existsSync(path.join(newDir, 'state.json'))) return false;
    if (!fs.existsSync(newDir)) {
      try { fs.renameSync(old, newDir); return true; } catch { /* something still has it open: move it piece by piece */ }
    }
    fs.mkdirSync(newDir, { recursive: true });
    for (const name of fs.readdirSync(old)) {
      const to = path.join(newDir, name);
      if (fs.existsSync(to)) continue;
      try { fs.renameSync(path.join(old, name), to); } catch { /* left where it was */ }
    }
    return true;
  } catch { return false; }
}

module.exports = { moveOldData };
