'use strict';
// Finds the projects already on this computer, so TGTHR opens with them listed.
// Two sources: the recent-folder lists other editors keep (VS Code and its relatives), and a
// shallow look through the home folder for folders that are clearly projects.
// Everything stays on the computer: only folder names, the git branch and a date are recorded,
// and no file inside a project is opened.

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');

// A folder holding one of these is a project.
const MARKERS = ['.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Gemfile', 'composer.json', 'pubspec.yaml', 'requirements.txt', 'CMakeLists.txt', 'deno.json', 'Package.swift'];
const MARKER_ENDS = ['.sln', '.csproj', '.xcodeproj'];
// Never looked into at any depth: dependencies and environments.
const SKIP_ALWAYS = new Set(['node_modules', 'site-packages', 'venv', '__pycache__']);
// Well-known folders that hold projects but are never one themselves, even if a stray project file sits in them.
const CONTAINERS = new Set(['documents', 'desktop', 'downloads', 'onedrive', 'dropbox', 'projects', 'code', 'repos', 'source', 'src', 'dev', 'work', 'sites', 'github', 'git']);
// Not looked into when found directly in the home folder: system folders, caches, other programs' files.
const SKIP = new Set(['node_modules', 'appdata', 'application data', 'library', 'applications', 'program files', 'windows', 'onedrivetemp', 'venv', 'env', 'site-packages', 'vendor', 'dist', 'build', 'target', 'out', 'bin', 'obj', 'pkg', 'go', 'snap', 'miniconda3', 'anaconda3', 'scoop', 'intel', 'perflogs', 'recovery', '$recycle.bin', 'system volume information', 'my music', 'my pictures', 'my videos', 'music', 'pictures', 'movies', 'videos', 'public', 'saved games', 'searches', 'links', 'contacts', 'favorites', '3d objects', 'local settings', 'cookies', 'nethood', 'printhood', 'recent', 'sendto', 'start menu', 'templates', 'trash']);
// macOS asks the person before a program may read these, so they are only searched when asked to.
const MAC_ASKS = new Set(['documents', 'desktop', 'downloads']);
const MAX_DEPTH = 4;
const MAX_FOLDERS = 15000;
const MAX_MS = 12000;
const MAX_PROJECTS = 200;

const same = (a, b) => (process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase());
const inside = (child, parent) => { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

// ----- other editors' recent folders -----
function editorDataDirs(home) {
  const names = ['Code', 'Code - Insiders', 'Cursor', 'Windsurf', 'VSCodium'];
  const base = process.platform === 'win32' ? (process.env.APPDATA || path.join(home, 'AppData', 'Roaming'))
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
      : (process.env.XDG_CONFIG_HOME || path.join(home, '.config'));
  return names.map((n) => path.join(base, n, 'User', 'globalStorage'));
}
function fromEditors(home) {
  const found = [];
  const add = (uri) => {
    if (typeof uri !== 'string' || !uri.startsWith('file://')) return; // remote folders are not on this computer
    try { found.push(path.resolve(fileURLToPath(uri))); } catch { /* not a usable path */ }
  };
  const take = (json) => { try { for (const e of JSON.parse(json).entries || []) add(e.folderUri); } catch { /* not what we expected */ } };
  for (const dir of editorDataDirs(home)) {
    try {
      // Current versions keep the list in a small database; it is opened read-only.
      const file = path.join(dir, 'state.vscdb');
      if (fs.existsSync(file)) {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(file, { readOnly: true });
        try { const row = db.prepare("SELECT value FROM ItemTable WHERE key = 'history.recentlyOpenedPathsList'").get(); if (row && row.value) take(String(row.value)); } finally { db.close(); }
      }
    } catch { /* locked, or a version without it */ }
    try {
      // Older versions kept it in a plain file.
      const j = JSON.parse(fs.readFileSync(path.join(dir, 'storage.json'), 'utf8'));
      const old = j.openedPathsList || {};
      for (const e of old.entries || []) add(e.folderUri);
      for (const u of old.workspaces3 || []) add(u);
    } catch { /* none */ }
  }
  return found;
}

// ----- looking through the home folder -----
async function isProject(dir, names) {
  const list = names || await fsp.readdir(dir).catch(() => []);
  return list.some((n) => MARKERS.includes(n) || MARKER_ENDS.some((e) => n.endsWith(e)));
}
async function walk(home, { deep, exclude }) {
  const found = [];
  const until = Date.now() + MAX_MS;
  let seen = 0;
  const visit = async (dir, depth) => {
    if (seen++ > MAX_FOLDERS || Date.now() > until || found.length >= MAX_PROJECTS) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    const container = depth === 1 && CONTAINERS.has(path.basename(dir).toLowerCase());
    if (depth > 0 && !container && await isProject(dir, entries.map((e) => e.name))) { found.push(dir); return; } // do not look for projects inside a project
    if (depth >= MAX_DEPTH) return;
    for (const e of entries) {
      const low = e.name.toLowerCase();
      if (low.startsWith('.') || low.startsWith('$') || SKIP_ALWAYS.has(low) || (depth === 0 && SKIP.has(low))) continue;
      let isDir = e.isDirectory() && !e.isSymbolicLink();
      // A cloud-synced folder (OneDrive) is reported as a link on Windows although it is an ordinary folder.
      if (!isDir && e.isSymbolicLink() && process.platform === 'win32') { try { isDir = (await fsp.lstat(path.join(dir, e.name))).isDirectory(); } catch { isDir = false; } }
      if (!isDir) continue;
      if (depth === 0 && process.platform === 'darwin' && !deep && MAC_ASKS.has(low)) continue;
      const next = path.join(dir, e.name);
      if (exclude.some((x) => inside(next, x))) continue;
      await visit(next, depth + 1);
    }
  };
  await visit(home, 0);
  return found;
}

// ----- what is shown about each project -----
async function describe(dir, source) {
  let st;
  try { st = await fsp.stat(dir); } catch { return null; }
  if (!st.isDirectory()) return null;
  let branch = '';
  let changed = st.mtimeMs;
  try {
    let git = path.join(dir, '.git');
    const gs = await fsp.stat(git);
    if (gs.isFile()) { // a worktree: the file points at the real folder
      const m = /^gitdir:\s*(.+)$/m.exec(await fsp.readFile(git, 'utf8'));
      if (m) git = path.resolve(dir, m[1].trim());
    }
    const head = (await fsp.readFile(path.join(git, 'HEAD'), 'utf8')).trim();
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    branch = m ? m[1] : '';
    for (const f of ['index', 'HEAD', 'logs/HEAD']) { try { changed = Math.max(changed, (await fsp.stat(path.join(git, f))).mtimeMs); } catch { /* not there */ } }
  } catch { /* not a git project */ }
  return { path: dir, name: path.basename(dir) || dir, branch, changed: Math.round(changed), source };
}

// Find projects. `deep` also searches the folders macOS asks about. `exclude` are folders never listed
// (TGTHR's own). Returns them most recently changed first.
async function scan({ home = os.homedir(), deep = false, exclude = [], never = [], extra = [] } = {}) {
  const out = new Map();
  const add = async (dir, source) => {
    const key = process.platform === 'linux' ? dir : dir.toLowerCase();
    if (out.has(key) || same(dir, home) || never.some((x) => same(path.resolve(x), dir)) || exclude.some((x) => inside(dir, x))) return;
    const d = await describe(dir, source);
    if (d) out.set(key, d);
  };
  for (const p of extra) await add(path.resolve(p), 'spark');           // folders already opened in TGTHR
  let editors = [];
  try { editors = fromEditors(home); } catch { editors = []; }
  for (const p of editors) {
    // On a Mac, a folder under Documents, Desktop or Downloads would raise the system's question; leave those for "Find more projects".
    if (process.platform === 'darwin' && !deep) { const top = path.relative(home, p).split(path.sep)[0].toLowerCase(); if (MAC_ASKS.has(top)) { const key = p.toLowerCase(); if (!out.has(key) && !same(p, home) && !never.some((x) => same(path.resolve(x), p)) && !exclude.some((x) => inside(p, x))) out.set(key, { path: p, name: path.basename(p), branch: '', changed: 0, source: 'editor', unchecked: true }); continue; } }
    await add(p, 'editor');
  }
  let walked = [];
  try { walked = await walk(home, { deep, exclude }); } catch { walked = []; }
  for (const p of walked) await add(p, 'found');
  return [...out.values()].sort((a, b) => b.changed - a.changed).slice(0, MAX_PROJECTS);
}

module.exports = { scan, describe, fromEditors, isProject };
