'use strict';
// The few git questions TGTHR asks about the open project: which branch, what has changed, what a
// file looked like at the last commit, and committing. Everything runs the person's own git, out
// of sight; if git is not installed these simply report "not a repository".

const { execFile } = require('child_process');

const run = (root, args, timeout = 15000) => new Promise((resolve) => {
  execFile('git', args, { cwd: root, windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } },
    (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || '').trim() || (err ? String(err.message) : '') }));
});

// Reads the first line of "git status -b": "## main...origin/main [ahead 1, behind 2]".
function parseHead(line) {
  const s = line.replace(/^## /, '');
  if (/^No commits yet on /.test(s)) return { branch: s.replace(/^No commits yet on /, '').trim(), ahead: 0, behind: 0 };
  if (/^HEAD \(no branch\)/.test(s)) return { branch: '', ahead: 0, behind: 0 };
  const m = /^(.+?)(?:\.\.\.\S+)?(?: \[(.+)\])?$/.exec(s) || [];
  const extra = m[2] || '';
  return { upstream: /\.\.\.\S/.test(s) && !/\bgone\b/.test(extra), branch: (m[1] || '').trim(), ahead: Number((/ahead (\d+)/.exec(extra) || [])[1] || 0), behind: Number((/behind (\d+)/.exec(extra) || [])[1] || 0) };
}

// { repo, branch, ahead, behind, files: [{ path, state }] } where state is M (changed), A (new) or D (deleted).
// The project's place inside its repository ("apps/site/"), or '' when the project is the repository.
async function prefixOf(root) {
  const r = await run(root, ['rev-parse', '--show-prefix']);
  return r.ok ? r.out.replace(/\r?\n$/, '') : '';
}

async function info(root) {
  // Only this project's files: git reports paths from the top of the repository, the editor from the project.
  // -z gives every name exactly as it is on disk (no quoting or escaping), one record per name.
  const r = await run(root, ['status', '--porcelain=v1', '-z', '-b', '-uall', '--', '.']);
  if (!r.ok) return { repo: false, branch: '', ahead: 0, behind: 0, files: [] };
  const prefix = await prefixOf(root);
  const records = r.out.split('\0').filter(Boolean);
  const head = parseHead(records[0] && records[0].startsWith('## ') ? records.shift() : '');
  const files = [];
  for (let i = 0; i < records.length; i++) {
    const line = records[i];
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    let file = line.slice(3);
    if (/[RC]/.test(code)) i++; // a rename or copy is followed by a record holding the old name
    if (prefix) { if (!file.startsWith(prefix)) continue; file = file.slice(prefix.length); }
    files.push({ path: file, state: code.includes('?') || code.includes('A') ? 'A' : code.includes('D') ? 'D' : 'M' });
  }
  return { repo: true, ...head, files };
}

// The file as it was at the last commit, or null if it was not in that commit.
async function original(root, rel) {
  if (!String(rel || '').trim()) return null;
  const r = await run(root, ['show', `HEAD:./${String(rel).replace(/\\/g, '/')}`]);
  return r.ok ? r.out : null;
}

// Plain words for the usual reasons a pull or push does not go through.
function explain(r, doing) {
  const why = `${r.err}\n${r.out}`;
  if (/could not read Username|Authentication failed|terminal prompts disabled|Permission denied \(publickey\)|could not read Password/i.test(why)) return `git needs you to sign in to the server before it can ${doing}. Open the Terminal and run "git ${doing}" once; after that it works from here.`;
  if (/Could not resolve host|unable to access|Connection (timed out|refused)|Network is unreachable/i.test(why)) return 'Could not reach the server. Check the internet connection and try again.';
  if (/Not possible to fast-forward|diverg|non-fast-forward|fetch first|rejected/i.test(why)) return doing === 'push' ? 'The server has changes you do not have yet. Pull first, then push.' : 'Your commits and the server\'s have gone different ways, so they need merging by hand. Open the Terminal and run "git pull".';
  if (/would be overwritten|Please commit your changes or stash/i.test(why)) return 'Some of your changed files would be overwritten. Commit them (or revert them) first, then pull.';
  if (/No configured push destination|does not appear to be a git repository|No such remote|no upstream|There is no tracking information/i.test(why)) return 'This project is not connected to a server yet. Add one in the Terminal with "git remote add origin <address>".';
  return (r.err || r.out).split('\n').filter(Boolean).slice(-3).join('\n') || `git could not ${doing}.`;
}

// Bring in the server's commits, only when that needs no merging.
async function pull(root) {
  const r = await run(root, ['pull', '--ff-only'], 120000);
  if (!r.ok) return { ok: false, message: explain(r, 'pull') };
  return { ok: true, message: /Already up to date/i.test(r.out) ? 'Already up to date.' : 'Pulled the latest changes.' };
}

// Send this branch's commits to the server. A branch the server has not seen is published under the same name.
async function push(root) {
  let r = await run(root, ['push'], 120000);
  if (!r.ok && /no upstream branch|has no upstream|--set-upstream/i.test(`${r.err}\n${r.out}`)) r = await run(root, ['push', '-u', 'origin', 'HEAD'], 120000);
  if (!r.ok) return { ok: false, message: explain(r, 'push') };
  return { ok: true, message: /Everything up-to-date/i.test(`${r.err}\n${r.out}`) ? 'Nothing new to push.' : 'Pushed.' };
}

// Put one file back to how it was at the last commit.
async function discard(root, rel) {
  const p = `./${String(rel || '').replace(/\\/g, '/')}`;
  if (p === './') return { ok: false, message: 'No file was named.' };
  const r = await run(root, ['checkout', 'HEAD', '--', p], 60000);
  return r.ok ? { ok: true, message: 'Reverted.' } : { ok: false, message: (r.err || r.out).split('\n').filter(Boolean).slice(-2).join('\n') || 'git could not revert the file.' };
}

// Commit what has changed, with the given message: everything in the project, or only the files named.
async function commit(root, message, files) {
  const text = String(message || '').trim();
  if (!text) return { ok: false, message: 'Write a short message saying what changed.' };
  const only = Array.isArray(files) && files.length ? files.map((f) => `./${String(f).replace(/\\/g, '/')}`) : null;
  const add = await run(root, ['add', '-A', '--', ...(only || ['.'])], 60000); // this project only, if it sits inside a bigger repository
  if (!add.ok) return { ok: false, message: add.err || 'git could not add the files.' };
  const c = await run(root, only ? ['commit', '-m', text, '--only', '--', ...only] : ['commit', '-m', text], 60000);
  if (!c.ok) {
    const why = `${c.err}\n${c.out}`;
    if (/nothing to commit/i.test(why)) return { ok: false, message: 'There is nothing to commit.' };
    if (/user\.(name|email)|Please tell me who you are/i.test(why)) return { ok: false, message: 'git does not know your name and email yet. Set them once in the terminal:\ngit config --global user.name "Your Name"\ngit config --global user.email "you@example.com"' };
    return { ok: false, message: (c.err || c.out).split('\n').filter(Boolean).slice(-4).join('\n') || 'The commit did not go through.' };
  }
  return { ok: true, message: (c.out.split('\n').find(Boolean) || 'Committed.').trim() };
}

module.exports = { info, original, commit, pull, push, discard, parseHead };
