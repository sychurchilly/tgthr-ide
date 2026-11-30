// Runs an agent's program so that nothing it starts ever shows a window.
//
//   Spark.exe scripts/quiet.js <the agent's script> [its arguments...]
//
// The agents are command-line tools. Started from a desktop app on Windows, each helper program
// they launch would briefly open its own console window. This makes every program started from
// here hidden, then hands over to the agent's own script unchanged. When an agent starts another
// script with this same runtime, that one is run through this file too, so the rule carries all
// the way down.

const cp = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');

const SELF = __filename;
const isOptions = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const same = (a, b) => { try { return path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase(); } catch { return false; } };
const isScript = (v) => typeof v === 'string' && /\.(c?js|mjs)$/i.test(v);
const log = (line) => { if (process.env.SPARK_QUIET_LOG) { try { require('fs').appendFileSync(process.env.SPARK_QUIET_LOG, `${process.pid} ${line}\n`); } catch { /* logging only */ } } };

// Each of these takes an options object somewhere after the command (and its argument list).
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const original = cp[name];
  if (typeof original !== 'function') continue;
  cp[name] = function hidden(...args) {
    // Another script run with this runtime: send it through this file as well.
    if (name === 'fork' && isScript(args[0]) && !same(args[0], SELF)) {
      const list = Array.isArray(args[1]) ? args[1] : [];
      const rest = Array.isArray(args[1]) ? args.slice(2) : args.slice(1);
      args = [SELF, [args[0], ...list], ...rest];
    } else if (name !== 'fork' && name !== 'exec' && name !== 'execSync' && same(args[0], process.execPath) && Array.isArray(args[1])) {
      const at = args[1].findIndex((a) => isScript(a));
      // Only when the script is the first real argument (anything before it would be runtime flags).
      if (at >= 0 && !same(args[1][at], SELF) && args[1].slice(0, at).every((a) => String(a).startsWith('-'))) {
        args[1] = [...args[1].slice(0, at), SELF, ...args[1].slice(at)];
      }
    }
    // A caller may pass undefined where the options go; treat that as no options given.
    while (args.length > 1 && args[args.length - 1] === undefined) args.pop();
    let at = args.findIndex((a, i) => i > 0 && isOptions(a));
    if (at < 0) {
      // No options were given: add them before a callback if there is one, otherwise at the end.
      const cb = args.findIndex((a) => typeof a === 'function');
      at = cb >= 0 ? cb : args.length;
      args.splice(at, 0, {});
    }
    args[at] = { ...args[at], windowsHide: true };
    log(`${name} ${String(args[0]).slice(-60)} ${Array.isArray(args[1]) ? args[1].join(' ').slice(0, 110) : ''}`);
    return original.apply(this, args);
  };
  // exec and execFile have a promise form reached through util.promisify.
  for (const sym of Object.getOwnPropertySymbols(original)) cp[name][sym] = original[sym];
}
// Code that imports these by name sees the same hidden versions.
try { require('module').syncBuiltinESMExports(); } catch { /* older runtime: the named imports stay as they were */ }

const target = process.argv[2];
if (!target) { console.error('quiet.js: no script given'); process.exit(2); }
// The agent should see its own script as the program being run.
process.argv.splice(1, 2, path.resolve(target));
import(pathToFileURL(path.resolve(target)).href).catch((err) => { console.error(err); process.exit(1); });
