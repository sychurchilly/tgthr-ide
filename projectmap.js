// Builds a compact outline of the project (files and the main things defined in them) that fits
// in a small model's context. The orchestrator uses it to pick files instead of opening them one by one.
const fs = require('fs/promises');
const path = require('path');

const CODE = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.css', '.scss', '.html', '.vue', '.svelte', '.go', '.rs', '.java', '.cs', '.php', '.rb']);
const SKIP_NAME = /(\.min\.(js|css)$|\.map$|package-lock\.json$|yarn\.lock$|pnpm-lock\.yaml$)/i;
const MAX_FILES_READ = 400;
const MAX_FILE_BYTES = 200 * 1024;

function symbolsOf(ext, text) {
  const found = [];
  const add = (re, group = 1) => { for (const m of text.matchAll(re)) { if (!found.includes(m[group])) found.push(m[group]); if (found.length >= 40) return; } };
  if (['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.svelte'].includes(ext)) {
    add(/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm);
    add(/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm);
    add(/^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|function|[A-Za-z_$][\w$]*\s*=>)/gm);
    add(/^\s*export\s+(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm);
  } else if (ext === '.py') {
    add(/^(?:async\s+)?def\s+([A-Za-z_]\w*)/gm);
    add(/^class\s+([A-Za-z_]\w*)/gm);
  } else if (ext === '.css' || ext === '.scss') {
    const vars = [];
    for (const m of text.matchAll(/(--[\w-]+)\s*:/g)) { if (!vars.includes(m[1])) vars.push(m[1]); }
    if (vars.length) found.push(`${vars.length} CSS variables (${vars.slice(0, 5).join(', ')}${vars.length > 5 ? ', …' : ''})`);
  } else if (ext === '.go') {
    add(/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm);
    add(/^type\s+([A-Za-z_]\w*)/gm);
  } else if (ext === '.rs') {
    add(/^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/gm);
    add(/^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/gm);
  } else if (['.java', '.cs', '.php'].includes(ext)) {
    add(/\b(?:class|interface|enum)\s+([A-Za-z_]\w*)/g);
  } else if (ext === '.rb') {
    add(/^\s*(?:def|class|module)\s+([A-Za-z_][\w.?!]*)/gm);
  }
  return found;
}

async function buildMap(ws, budget = 6000) {
  const files = await ws.listFiles(3000);
  if (!files.length) return '(the project folder is empty)';

  const entries = [];
  let read = 0;
  for (const rel of files) {
    const ext = path.extname(rel).toLowerCase();
    const entry = { rel, lines: null, symbols: [] };
    if (CODE.has(ext) && !SKIP_NAME.test(rel) && read < MAX_FILES_READ) {
      try {
        const st = await fs.stat(ws.abs(rel));
        if (st.size <= MAX_FILE_BYTES) {
          const text = await fs.readFile(ws.abs(rel), 'utf8');
          read++;
          entry.lines = text.split('\n').length;
          entry.symbols = symbolsOf(ext, text);
        }
      } catch { /* unreadable: list the name only */ }
    }
    entries.push(entry);
  }

  // Try progressively shorter renderings until one fits the budget.
  const render = (maxSymbols) => entries.map((e) => {
    let line = e.rel;
    if (e.lines !== null) line += ` (${e.lines} lines)`;
    if (maxSymbols > 0 && e.symbols.length) {
      line += `: ${e.symbols.slice(0, maxSymbols).join(', ')}${e.symbols.length > maxSymbols ? ', …' : ''}`;
    }
    return line;
  }).join('\n');

  for (const n of [12, 6, 3, 0]) {
    const out = render(n);
    if (out.length <= budget) return out;
  }

  // Still too big: summarise by folder.
  const dirs = new Map();
  for (const e of entries) {
    const d = path.posix.dirname(e.rel);
    if (!dirs.has(d)) dirs.set(d, []);
    dirs.get(d).push(path.posix.basename(e.rel));
  }
  let out = '';
  for (const [d, names] of dirs) {
    const line = `${d === '.' ? '(root)' : `${d}/`} — ${names.length} files: ${names.slice(0, 8).join(', ')}${names.length > 8 ? ', …' : ''}\n`;
    if (out.length + line.length > budget) { out += `… and more folders (${files.length} files in total; use list_dir and search)\n`; break; }
    out += line;
  }
  return out.trim();
}

module.exports = { buildMap };
