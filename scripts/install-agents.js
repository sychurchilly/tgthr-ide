// Fetches the coding agents (Claude, ChatGPT / Codex, Kimi) into TGTHR's own folder.
// The Windows installer runs this while TGTHR is being installed, so they are in place before the
// first start. It is run by TGTHR's own program acting as the JavaScript runtime:
//   ELECTRON_RUN_AS_NODE=1 TGTHR.exe resources/app/scripts/install-agents.js
// It never fails the installation: anything not fetched here is fetched when TGTHR first starts.

const path = require('path');
const os = require('os');
const acp = require('../acp.js');
const { moveOldData } = require('../migrate.js');

// TGTHR's data folder for this user (the same place the app itself uses).
function dataDir() {
  if (process.env.SPARK_USER_DATA) return process.env.SPARK_USER_DATA;
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'TGTHR');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'TGTHR');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'TGTHR');
}

(async () => {
  if (!process.env.SPARK_USER_DATA) moveOldData(dataDir()); // a copy installed under the earlier name keeps its settings and agents
  acp.configure({ agentsDir: path.join(dataDir(), 'agents'), runtime: process.execPath, npmCli: path.join(__dirname, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js') });
  // A new installation starts signed out: nobody is signed in to a plan until they choose to be.
  // (An update from inside TGTHR keeps the sign-ins.)
  if (process.argv.includes('--fresh')) { acp.forgetAccounts(); console.log('Sign-ins cleared: plans are connected from inside TGTHR.'); }
  acp.removeRetired();
  const todo = acp.missingAgents();
  if (!todo.length) { console.log('AI agents are already installed.'); try { acp.writeLaunchers(); } catch { /* fine */ } return; }
  let lastLine = 0;
  const r = await acp.installMissing((e) => {
    if (e.state === 'installing' && Date.now() - lastLine > 2500) { lastLine = Date.now(); console.log(`Installing ${e.name}... ${Math.round(e.bytes / 1e6)} MB`); }
    else if (e.state === 'done') console.log(`Installed ${e.name} (${Math.round(e.bytes / 1e6)} MB)`);
    else if (e.state === 'failed') console.log(`${e.name} will be installed when TGTHR starts (${e.message})`);
  });
  console.log(`Done: ${r.installed.length} installed${r.failed.length ? `, ${r.failed.length} left for later` : ''}.`);
})().catch((e) => { console.log(`Agents will be installed when TGTHR starts (${e.message}).`); }).finally(() => setTimeout(() => process.exit(0), 200));

// Never hold the installer up for longer than this.
setTimeout(() => { console.log('Taking too long; the rest will be installed when TGTHR starts.'); process.exit(0); }, 25 * 60 * 1000).unref();
