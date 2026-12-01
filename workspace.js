// File access confined to one workspace folder. Used by both the UI and the agents.
const path = require('path');
const fs = require('fs/promises');

const IGNORE = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', 'target',
  '__pycache__', '.venv', 'venv', '.cache', 'coverage', '.turbo',
]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;

class Workspace {
  constructor(root) {
    this.root = path.resolve(root);
    this.name = path.basename(this.root);
  }

  // Resolve a workspace-relative path, refusing anything that escapes the root.
  abs(rel = '') {
    const p = path.resolve(this.root, rel || '.');
    // Windows and macOS ignore case in names; Linux does not, so there the comparison must be exact.
    const fold = (s) => (process.platform === 'linux' ? s : s.toLowerCase());
    const r = fold(this.root);
    const q = fold(p);
    // A root such as D:\ or / already ends with the separator.
    const prefix = r.endsWith(path.sep) ? r : r + path.sep;
    if (q !== r && !q.startsWith(prefix)) {
      throw new Error(`Path is outside the workspace: ${rel}`);
    }
    return p;
  }

  rel(abs) {
    return path.relative(this.root, abs).split(path.sep).join('/');
  }

  async listDir(rel = '') {
    const dir = this.abs(rel);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => !(e.isDirectory() && IGNORE.has(e.name)) && !/^(\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(e.name))
      .map((e) => ({ name: e.name, dir: e.isDirectory(), path: this.rel(path.join(dir, e.name)) }))
      .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  }

  async exists(rel) {
    try { await fs.access(this.abs(rel)); return true; } catch { return false; }
  }

  async readText(rel) {
    const p = this.abs(rel);
    const st = await fs.stat(p);
    if (st.isDirectory()) throw new Error(`${rel} is a folder, not a file`);
    if (st.size > MAX_FILE_BYTES) throw new Error(`${rel} is too large to open (${Math.round(st.size / 1024)} KB)`);
    // Only plain UTF-8 text is opened. Reading anything else as text and saving it again would
    // silently damage it (images, or source files in an older encoding).
    const buf = await fs.readFile(p);
    if (buf.includes(0)) throw new Error(`${rel} is not a text file, so TGTHR cannot open or edit it.`);
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf); }
    catch { throw new Error(`${rel} is not saved as UTF-8 text, so TGTHR cannot edit it without damaging it. Convert it to UTF-8 first.`); }
  }

  async writeText(rel, content) {
    const p = this.abs(rel);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, content, 'utf8');
  }

  // Every file in the project (ignored folders skipped), as workspace-relative paths.
  async listFiles(max = 5000) {
    const out = [];
    const walk = async (rel) => {
      if (out.length >= max) return;
      let entries;
      try { entries = await this.listDir(rel); } catch { return; }
      for (const e of entries) {
        if (out.length >= max) return;
        if (e.dir) await walk(e.path); else out.push(e.path);
      }
    };
    await walk('');
    return out;
  }

  async create(rel, isDir = false) {
    if (!rel || !String(rel).trim()) throw new Error('A name is required');
    if (await this.exists(rel)) throw new Error(`${rel} already exists`);
    if (isDir) await fs.mkdir(this.abs(rel), { recursive: true });
    else await this.writeText(rel, '');
    return this.rel(this.abs(rel));
  }

  async rename(from, to) {
    if (!to || !String(to).trim()) throw new Error('A name is required');
    if (!(await this.exists(from))) throw new Error(`${from} does not exist`);
    if (await this.exists(to)) throw new Error(`${to} already exists`);
    await fs.mkdir(path.dirname(this.abs(to)), { recursive: true });
    await fs.rename(this.abs(from), this.abs(to));
    return this.rel(this.abs(to));
  }

  async remove(rel) {
    const p = this.abs(rel);
    if (p.toLowerCase() === this.root.toLowerCase()) throw new Error('Refusing to remove the workspace folder');
    await fs.rm(p, { force: true });
  }

  // Case-insensitive text search. Returns lines formatted as "path:line: text".
  async search(query, maxResults = 60) {
    const needle = String(query || '').toLowerCase();
    if (!needle) return [];
    const results = [];
    let scanned = 0;
    const walk = async (rel) => {
      if (results.length >= maxResults || scanned > 5000) return;
      let entries;
      try { entries = await this.listDir(rel); } catch { return; }
      for (const e of entries) {
        if (results.length >= maxResults) return;
        if (e.dir) { await walk(e.path); continue; }
        scanned++;
        let text;
        try {
          const st = await fs.stat(this.abs(e.path));
          if (st.size > 1024 * 1024) continue;
          text = await fs.readFile(this.abs(e.path), 'utf8');
        } catch { continue; }
        if (text.slice(0, 2000).includes('\u0000')) continue; // binary
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && results.length < maxResults; i++) {
          if (lines[i].toLowerCase().includes(needle)) {
            results.push(`${e.path}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          }
        }
      }
    };
    await walk('');
    return results;
  }
}

module.exports = { Workspace };
