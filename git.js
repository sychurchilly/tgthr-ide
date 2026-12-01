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
  return { branch: (m[1] || '').trim(), ahead: Number((/ahead (\d+)/.exec(extra) || [])[1] || 0), behind: Number((/behind (\d+)/.exec(extra) || [])[1] || 0) };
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

// Commit everything that has changed, with the given message.
async function commit(root, message) {
  const text = String(message || '').trim();
  if (!text) return { ok: false, message: 'Write a short message saying what changed.' };
  const add = await run(root, ['add', '-A', '--', '.'], 60000); // this project only, if it sits inside a bigger repository
  if (!add.ok) return { ok: false, message: add.err || 'git could not add the files.' };
  const c = await run(root, ['commit', '-m', text], 60000);
  if (!c.ok) {
    const why = `${c.err}\n${c.out}`;
    if (/nothing to commit/i.test(why)) return { ok: false, message: 'There is nothing to commit.' };
    if (/user\.(name|email)|Please tell me who you are/i.test(why)) return { ok: false, message: 'git does not know your name and email yet. Set them once in the terminal:\ngit config --global user.name "Your Name"\ngit config --global user.email "you@example.com"' };
    return { ok: false, message: (c.err || c.out).split('\n').filter(Boolean).slice(-4).join('\n') || 'The commit did not go through.' };
  }
  return { ok: true, message: (c.out.split('\n').find(Boolean) || 'Committed.').trim() };
}

module.exports = { info, original, commit, parseHead };
