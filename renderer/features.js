'use strict';
/* global monaco, $, api, el, editor, tabs, activePath, review, hasFolder, expanded, notice, cleanError,
   openFile, closeTab, saveTab, isDirty, reloadTabs, refreshTree, normPath, autoGrow, saveUi */

// Editor features layered on top of app.js: go-to-file and project search, file operations,
// @-mentions, inline edit (Ctrl+K), restore points, the website preview, and the rules file.

// ---------- project file list (shared by the palette and @-mentions) ----------

let fileCache = { at: 0, list: [] };
async function projectFiles(force = false) {
  if (force || Date.now() - fileCache.at > 4000) {
    try { fileCache = { at: Date.now(), list: await api.listFiles() }; } catch { fileCache = { at: Date.now(), list: [] }; }
  }
  return fileCache.list;
}
function filesChanged() { fileCache.at = 0; }

function scoreFile(path, q) {
  if (!q) return 1;
  const p = path.toLowerCase();
  const base = p.slice(p.lastIndexOf('/') + 1);
  const bi = base.indexOf(q);
  if (bi >= 0) return 300 - bi * 2 - base.length * 0.1 + (base.startsWith(q) ? 40 : 0);
  const pi = p.indexOf(q);
  if (pi >= 0) return 150 - pi * 0.5 - p.length * 0.05;
  let i = 0; // letters in order, anywhere in the path
  for (const ch of p) if (ch === q[i]) i++;
  return i === q.length ? 20 - p.length * 0.05 : -1;
}
function matchFiles(list, query, limit) {
  const q = query.toLowerCase().replace(/\\/g, '/');
  return list.map((p) => ({ p, s: scoreFile(p, q) })).filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s || a.p.localeCompare(b.p)).slice(0, limit).map((x) => x.p);
}

// ---------- palette: go to file (Ctrl+P), search project (Ctrl+Shift+F), and name prompts ----------

let pal = null;

function closePalette(value = null) {
  if (!pal) return;
  const p = pal;
  pal = null;
  clearTimeout(p.timer);
  $('palette').hidden = true;
  p.resolve(value);
}

function renderPalette() {
  const list = $('palette-list');
  list.textContent = '';
  if (!pal.items.length) { if (pal.empty) list.append(el('div', 'pempty', pal.empty)); return; }
  pal.items.forEach((it, i) => {
    const row = el('div', `pitem${i === pal.sel ? ' sel' : ''}`);
    row.append(el('span', 'main', it.main));
    if (it.sub) row.append(el('span', it.code ? 'code' : it.keys ? 'keys' : 'sub', it.sub));
    row.onmousedown = (e) => { e.preventDefault(); pal.sel = i; choosePalette(); };
    list.append(row);
  });
  list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}

async function updatePalette() {
  const mine = pal;
  const q = $('palette-input').value.trim();
  if (pal.mode === 'commands') {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    pal.items = commandList().filter((c) => words.every((w) => c.main.toLowerCase().includes(w)));
    pal.empty = 'No matching command.';
    pal.sel = 0;
    renderPalette();
  } else if (pal.mode === 'files') {
    const files = await projectFiles();
    if (pal !== mine) return;
    pal.items = matchFiles(files, q, 50).map((p) => ({ main: p.split('/').pop(), sub: p, path: p }));
    pal.empty = files.length ? 'No matching files.' : 'This project has no files yet.';
    pal.sel = 0;
    renderPalette();
  } else if (pal.mode === 'search') {
    clearTimeout(pal.timer);
    if (q.length < 2) { pal.items = []; pal.empty = 'Type at least two characters.'; renderPalette(); return; }
    pal.timer = setTimeout(async () => {
      let hits = [];
      try { hits = await api.searchFiles(q); } catch { /* shown as no matches */ }
      if (pal !== mine) return;
      pal.items = hits.map((h) => {
        const m = /^(.*?):(\d+): (.*)$/.exec(h);
        return m ? { main: `${m[1].split('/').pop()}:${m[2]}`, sub: m[3], code: true, path: m[1], line: Number(m[2]) } : null;
      }).filter(Boolean);
      pal.empty = `No matches for "${q}".`;
      pal.sel = 0;
      renderPalette();
    }, 220);
  }
}

function choosePalette() {
  if (pal.mode === 'ask') return closePalette($('palette-input').value.trim() || null);
  const it = pal.items[pal.sel];
  if (!it) return;
  closePalette();
  if (it.run) { try { Promise.resolve(it.run()).catch((e) => notice(cleanError(e), 'error')); } catch (e) { notice(cleanError(e), 'error'); } return; }
  openFile(it.path).then(() => {
    if (it.line && activePath === it.path) {
      editor.setPosition({ lineNumber: it.line, column: 1 });
      editor.revealLineInCenter(it.line);
      editor.focus();
    }
  });
}

// Every action in TGTHR, for the command palette (Ctrl+Shift+P). Shortcuts listed are the real ones.
function commandList() {
  const click = (id) => () => $(id).click();
  const mod = api.platform === 'darwin' ? 'Cmd' : 'Ctrl';
  const k = (s) => s.replace(/Ctrl/g, mod);
  const list = [
    ['Go to file', k('Ctrl+P'), () => goToFile()],
    ['Search in project', k('Ctrl+Shift+F'), () => searchProject()],
    ['New file', '', () => newItem('', false)],
    ['New folder', '', () => newItem('', true)],
    ['Save file', k('Ctrl+S'), () => saveTab(focusedTab())],
    ['Close file', k('Ctrl+W'), () => { if (activePath) closeTab(activePath); }],
    ['Open folder', k('Ctrl+O'), () => openFolder()],
    ['Close project', k('Ctrl+Shift+W'), () => closeProject()],
    ['Show project in file manager', '', click('reveal-folder')],
    ['Ask the assistant', k('Ctrl+L'), () => $('input').focus()],
    ['New chat', '', click('new-chat')],
    ['Chat history', '', click('history-open')],
    ['Compact chat', '', () => compactNow()],
    ['Switch model', '', click('model-chip')],
    ['Review all changes', '', click('review-all')],
    ['Keep all changes', '', click('accept-all')],
    ['Undo all changes', '', click('reject-all')],
    ['Open project rules', '', click('rules-open')],
    ['Toggle terminal', k('Ctrl+`'), () => toggleTerminal()],
    ['Toggle file list', k('Ctrl+B'), () => document.body.classList.toggle('no-sidebar')],
    ['Toggle preview', '', click('preview-toggle')],
    ['Toggle auto-save', '', click('autosave-toggle')],
    ['Run the project check now', '', () => runProjectCheck(true)],
    ['Settings', k('Ctrl+,'), () => window.__ui.openSettings()],
    ['Settings: Local models', '', () => window.__ui.openSettings('local')],
    ['Settings: Cloud providers', '', () => window.__ui.openSettings('cloud')],
    ['Check for updates', '', () => window.__ui.openSettings('updates')],
  ];
  return list.map(([main, sub, run]) => ({ main, sub, keys: true, run }));
}
function openCommands() { return openPalette('commands', { title: 'Commands', placeholder: 'Type a command' }); }

function openPalette(mode, { title, value = '', placeholder = '' }) {
  closePalette();
  return new Promise((resolve) => {
    pal = { mode, items: [], sel: 0, empty: '', resolve, timer: null };
    $('palette-title').textContent = title;
    const input = $('palette-input');
    input.value = value;
    input.placeholder = placeholder;
    $('palette-list').textContent = '';
    $('palette').hidden = false;
    input.focus();
    input.setSelectionRange(value.length, value.length);
    if (mode !== 'ask') updatePalette();
  });
}
const ask = (title, value = '') => openPalette('ask', { title, value });
const goToFile = () => hasFolder && openPalette('files', { title: 'Go to file', placeholder: 'Type part of a file name' });
const searchProject = () => hasFolder && openPalette('search', { title: 'Search in project', placeholder: 'Text to find' });

// ---------- file operations and the right-click menu ----------

const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const under = (p, root) => p === root || p.startsWith(`${root}/`);

function expandTo(path) {
  let d = dirOf(path);
  while (d) { expanded.add(d); d = dirOf(d); }
}

async function newItem(baseDir, isDir) {
  const name = await ask(isDir ? 'New folder: name' : 'New file: name (can include folders, such as src/utils.js)', baseDir ? `${baseDir}/` : '');
  if (!name) return;
  try {
    const p = await api.createPath(normPath(name), isDir);
    filesChanged();
    expandTo(isDir ? `${p}/x` : p);
    await refreshTree();
    if (!isDir) await openFile(p);
  } catch (e) { notice(cleanError(e), 'error'); }
}

async function closeTabsUnder(path) {
  const affected = [...tabs.keys()].filter((p) => under(p, path));
  for (const p of affected) closeTab(p, true);
  return affected;
}

async function renameItem(entry) {
  const to = await ask('Rename or move: new path', entry.path);
  if (!to || normPath(to) === entry.path) return;
  try {
    for (const p of [...tabs.keys()].filter((x) => under(x, entry.path))) { const t = tabs.get(p); if (isDirty(t)) await saveTab(t); }
    const wasOpen = !entry.dir && tabs.has(entry.path);
    const np = await api.renamePath(entry.path, normPath(to));
    await closeTabsUnder(entry.path);
    filesChanged();
    expandTo(np);
    await refreshTree();
    if (wasOpen) await openFile(np);
  } catch (e) { notice(cleanError(e), 'error'); }
}

async function deleteItem(entry) {
  if (!(await uiConfirm({ title: 'Delete this item?', body: `"${entry.path}" will be moved to the Recycle Bin.`, ok: 'Delete', danger: true }))) return;
  try {
    await api.trashPath(entry.path);
    await closeTabsUnder(entry.path);
    filesChanged();
    await refreshTree();
  } catch (e) { notice(cleanError(e), 'error'); }
}

function hideMenu() { $('ctx').hidden = true; }
function showMenu(ev, items) {
  ev.preventDefault();
  const m = $('ctx');
  m.textContent = '';
  for (const it of items) {
    if (it === '-') { m.append(el('hr')); continue; }
    const b = el('button', it.danger ? 'danger' : '', it.label);
    if (it.keys) b.append(el('span', 'mkey', it.keys)); // the shortcut, shown at the right
    b.disabled = !!it.disabled;
    b.onclick = () => { hideMenu(); it.run(); };
    m.append(b);
  }
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(4, Math.min(ev.clientX, window.innerWidth - r.width - 6))}px`;
  m.style.top = `${Math.max(4, Math.min(ev.clientY, window.innerHeight - r.height - 6))}px`;
}

// entry is a tree item ({ path, dir }) or null for the empty area below the tree.
function showTreeMenu(ev, entry) {
  if (!hasFolder) return;
  const base = entry ? (entry.dir ? entry.path : dirOf(entry.path)) : '';
  const reveal = () => api.revealFolder(entry ? entry.path : undefined).catch((e) => notice(cleanError(e), 'error'));
  const items = [
    { label: 'New file…', run: () => newItem(base, false) },
    { label: 'New folder…', run: () => newItem(base, true) },
  ];
  if (entry) {
    items.push('-', { label: 'Rename or move…', run: () => renameItem(entry) }, { label: 'Delete', danger: true, run: () => deleteItem(entry) });
    if (!entry.dir) items.push({ label: 'Mention in chat', run: () => insertMention(entry.path) });
  }
  items.push('-', { label: 'Show in File Explorer', run: reveal });
  showMenu(ev, items);
}

// ---------- @-mentions in the chat box ----------

let men = null;

// A name with spaces is quoted so it is still read as one file.
const mentionText = (p) => (/\s/.test(p) ? `@"${p}"` : `@${p}`);
function mentionToken() {
  const i = $('input');
  const upto = i.value.slice(0, i.selectionStart);
  const m = /(^|\s)@([^\s@]*)$/.exec(upto);
  return m ? { start: upto.length - m[2].length - 1, query: m[2] } : null;
}
function hideMention() { men = null; $('mention').hidden = true; }
function renderMention() {
  const box = $('mention');
  box.textContent = '';
  men.items.forEach((p, i) => {
    const row = el('div', `pitem${i === men.sel ? ' sel' : ''}`);
    row.append(el('span', 'main', p.split('/').pop()), el('span', 'sub', p));
    row.onmousedown = (e) => { e.preventDefault(); men.sel = i; pickMention(); };
    box.append(row);
  });
  box.hidden = false;
  box.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}
async function updateMention() {
  const tok = mentionToken();
  if (!tok || !hasFolder) return hideMention();
  const files = await projectFiles();
  const now = mentionToken();
  if (!now || now.start !== tok.start) return hideMention();
  const items = matchFiles(files, now.query, 8);
  if (!items.length) return hideMention();
  men = { start: now.start, items, sel: 0 };
  renderMention();
}
function pickMention() {
  const i = $('input');
  const p = men.items[men.sel];
  const end = i.selectionStart;
  const token = mentionText(p);
  i.value = `${i.value.slice(0, men.start)}${token} ${i.value.slice(end)}`;
  const pos = men.start + token.length + 1;
  i.setSelectionRange(pos, pos);
  hideMention();
  autoGrow();
  i.focus();
}
function insertMention(path) {
  const i = $('input');
  const sep = i.value && !/\s$/.test(i.value) ? ' ' : '';
  i.value += `${sep}${mentionText(path)} `;
  autoGrow();
  i.focus();
}

// ---------- restore points on user messages ----------

function userBubble(text, checkpoint) {
  const b = el('div', 'msg user');
  b.append(el('span', null, text));
  if (checkpoint) addRestore(b, checkpoint);
  return b;
}

function addRestore(bubble, checkpoint) {
  const btn = el('button', 'restore', 'Restore');
  btn.title = 'Put the project files back to how they were just before this message';
  btn.onclick = async () => {
    if (!(await uiConfirm({ title: 'Restore the project to this point?', body: ['The files go back to how they were just before this message. Everything the assistant changed from this message onward will be undone.', 'Edits you made by hand are not tracked, so they are not restored.'], ok: 'Restore', danger: true }))) return;
    try {
      const out = await api.checkpointRestore(checkpoint);
      for (const u of out) if (u.deleted) closeTab(u.path, true);
      await reloadTabs(out.filter((u) => !u.deleted).map((u) => u.path));
      filesChanged();
      await refreshTree();
      previewChanged();
      notice(out.length ? `Restored ${out.length} file${out.length === 1 ? '' : 's'} to an earlier point.` : 'Nothing to restore: the assistant has not changed any files since that message.');
      // This restore point and every later one are now used up.
      for (const other of document.querySelectorAll('#messages .msg.user')) {
        if (other === bubble || (bubble.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING)) other.querySelector('.restore')?.remove();
      }
    } catch (e) {
      notice(cleanError(e), 'error');
      if (/no longer available/.test(String(e))) btn.remove();
    }
  };
  bubble.append(btn);
}

// ---------- inline edit (Ctrl+K) ----------

let inl = null;
const LF = () => monaco.editor.EndOfLinePreference.LF;

function endOf(start, text) {
  const lines = text.split('\n');
  return lines.length === 1
    ? { lineNumber: start.lineNumber, column: start.column + text.length }
    : { lineNumber: start.lineNumber + lines.length - 1, column: lines[lines.length - 1].length + 1 };
}
// Models sometimes wrap their answer in a code fence even when told not to.
function stripFence(t) {
  return t.replace(/\r\n/g, '\n').replace(/^\s*```[\w+#.-]*[ \t]*\n/, '').replace(/\n```\s*$/, '');
}
const inlineDecor = (range) => [{ range, options: { isWholeLine: true, className: 'inline-line' } }];

function startInline() {
  if (inl || review || !activePath || !editor.getModel()) return;
  const model = editor.getModel();
  const sel = editor.getSelection();
  let first = sel.startLineNumber;
  let last = sel.endLineNumber;
  if (!sel.isEmpty() && sel.endColumn === 1 && last > first) last--; // selection ended at the start of the next line
  const range = new monaco.Range(first, 1, last, model.getLineMaxColumn(last));
  inl = { model, range, cur: range, original: model.getValueInRange(range, LF()), acc: '', running: false, decor: editor.createDecorationsCollection(inlineDecor(range)) };
  $('inline-bar').hidden = false;
  $('inline-status').textContent = 'Enter to apply · Esc to cancel';
  const input = $('inline-input');
  input.disabled = false;
  input.value = '';
  input.placeholder = sel.isEmpty() ? `Describe what to write or change on line ${first}…` : `Describe the change to lines ${first}–${last}…`;
  input.focus();
}

function closeInline() {
  const s = inl;
  inl = null;
  if (!s) return;
  s.decor.clear();
  $('inline-bar').hidden = true;
  $('inline-input').disabled = false;
  editor.focus();
}

function cancelInline() {
  if (!inl) return;
  if (inl.running) {
    api.inlineCancel();
    if (!inl.model.isDisposed()) inl.model.applyEdits([{ range: inl.cur, text: inl.original }]);
  }
  closeInline();
}

async function submitInline() {
  if (!inl || inl.running) return;
  const instruction = $('inline-input').value.trim();
  if (!instruction) return;
  const mine = inl;
  const { model, range } = mine;
  mine.running = true;
  $('inline-input').disabled = true;
  $('inline-status').textContent = 'Writing… Esc to cancel';
  const lastLine = model.getLineCount();
  const before = model.getValueInRange(new monaco.Range(1, 1, range.startLineNumber, 1), LF());
  const after = model.getValueInRange(new monaco.Range(range.endLineNumber, range.endColumn, lastLine, model.getLineMaxColumn(lastLine)), LF());
  let res;
  try { res = await api.inlineEdit({ path: activePath, before, selected: mine.original, after, instruction, mode: effectiveMode() }); } catch (e) { res = { ok: false, error: cleanError(e) }; }
  if (inl !== mine) return; // cancelled while waiting
  if (model.isDisposed()) return closeInline();
  // Put the original back, then apply the result as one edit so a single Ctrl+Z undoes it.
  model.applyEdits([{ range: mine.cur, text: mine.original }]);
  if (res.ok) {
    const final = stripFence(res.text || '').replace(/\s+$/, '');
    if (final && final !== mine.original) {
      model.pushStackElement();
      model.pushEditOperations([], [{ range, text: final }], () => null);
      model.pushStackElement();
    }
  } else if (!res.cancelled) {
    notice(res.error || 'The inline edit failed.', 'error');
  }
  closeInline();
}

function onInlineToken(text) {
  if (!inl || !inl.running || inl.model.isDisposed()) return;
  inl.acc += text;
  const shown = stripFence(inl.acc);
  const start = inl.range.getStartPosition();
  inl.model.applyEdits([{ range: inl.cur, text: shown }]);
  const e = endOf(start, shown);
  inl.cur = new monaco.Range(start.lineNumber, start.column, e.lineNumber, e.column);
  inl.decor.set(inlineDecor(inl.cur));
  editor.revealLineInCenterIfOutsideViewport(e.lineNumber);
}

// ---------- website preview ----------

const pv = { open: false, isFile: false, timer: null };

async function resolvePreview(value) {
  const v = String(value || '').trim();
  if (!v) return { error: 'Type a file in this project (for example index.html) or a local address (for example http://localhost:3000).' };
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(v)) return resolvePreview(`http://${v}`);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
    let u;
    try { u = new URL(v); } catch { return { error: 'That address is not valid.' }; }
    if (!/^https?:$/.test(u.protocol) || !['localhost', '127.0.0.1'].includes(u.hostname)) {
      return { error: 'The preview only shows local addresses (localhost) and files in this project.' };
    }
    return { src: u.href, isFile: false };
  }
  const st = await api.getState();
  if (!st.root) return { error: 'Open a folder first.' };
  const rel = normPath(v);
  if (!(await projectFiles(true)).includes(rel)) return { error: `"${rel}" was not found in this project. Type a file path, or a local address such as http://localhost:3000.` };
  const root = st.root.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A/, '$1:');
  return { src: `file:///${root}/${rel.split('/').map(encodeURIComponent).join('/')}?t=${Date.now()}`, isFile: true };
}

async function loadPreview() {
  const frame = $('preview-frame');
  const msg = $('preview-msg');
  const r = await resolvePreview($('preview-url').value);
  if (r.error) {
    frame.hidden = true;
    frame.removeAttribute('src');
    msg.textContent = r.error;
    msg.hidden = false;
    pv.isFile = false;
    return;
  }
  msg.hidden = true;
  frame.hidden = false;
  pv.isFile = r.isFile;
  // A page opened from the project folder is kept separate from TGTHR's own window. A local web
  // server keeps its own storage and cookies, which is safe because it is a different site.
  frame.setAttribute('sandbox', r.isFile ? 'allow-scripts allow-forms allow-modals' : 'allow-scripts allow-same-origin allow-forms allow-modals');
  frame.src = r.src;
}

// Called after a file is saved or the agent writes one: refresh file-based previews.
function previewChanged() {
  if (!pv.open || !pv.isFile) return;
  clearTimeout(pv.timer);
  pv.timer = setTimeout(loadPreview, 300);
}

async function togglePreview(show) {
  const want = show ?? !pv.open;
  pv.open = want;
  $('preview').hidden = !want;
  $('preview-resizer').hidden = !want;
  $('preview-toggle').classList.toggle('on', want);
  if (want) {
    if (!$('preview-url').value.trim()) {
      const files = await projectFiles(true);
      $('preview-url').value = ['index.html', 'public/index.html', 'dist/index.html', 'src/index.html'].find((c) => files.includes(c)) || 'http://localhost:3000';
    }
    await loadPreview();
  } else {
    $('preview-frame').removeAttribute('src');
  }
  saveUi();
}

const previewState = () => ({ previewOpen: pv.open, previewUrl: $('preview-url').value.trim() });
async function applyPreviewState(ui) {
  $('preview-url').value = (ui && ui.previewUrl) || '';
  await togglePreview(!!(ui && ui.previewOpen));
}

// ---------- wiring ----------

function initFeatures() {
  initMore();
  initMore2();
  // Palette
  const pin = $('palette-input');
  pin.addEventListener('input', () => { if (pal && pal.mode !== 'ask') updatePalette(); });
  pin.addEventListener('keydown', (e) => {
    if (!pal) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (pal.items.length) { pal.sel = (pal.sel + (e.key === 'ArrowDown' ? 1 : -1) + pal.items.length) % pal.items.length; renderPalette(); }
    } else if (e.key === 'Enter') { e.preventDefault(); choosePalette(); }
  });
  $('palette').addEventListener('mousedown', (e) => { if (e.target === $('palette')) closePalette(); });

  // Right-click menu
  window.addEventListener('mousedown', (e) => { if (!$('ctx').hidden && !(e.target instanceof Element && e.target.closest('#ctx'))) hideMenu(); }, true);
  window.addEventListener('blur', hideMenu);
  $('tree').addEventListener('contextmenu', (e) => { if (!(e.target instanceof Element && e.target.closest('.row'))) showTreeMenu(e, null); });
  $('new-file').onclick = (e) => showMenu({ preventDefault: () => e.preventDefault(), clientX: $('new-file').getBoundingClientRect().left, clientY: $('new-file').getBoundingClientRect().bottom + 4 }, [
    { label: 'New file…', run: () => newItem('', false) },
    { label: 'New folder…', run: () => newItem('', true) },
  ]);

  // @-mentions: registered in the capture phase so it sees keys before the chat box sends on Enter.
  const input = $('input');
  input.addEventListener('input', updateMention);
  input.addEventListener('click', updateMention);
  input.addEventListener('blur', () => setTimeout(hideMention, 120));
  input.addEventListener('keydown', (e) => {
    if (!men) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); e.stopImmediatePropagation();
      men.sel = (men.sel + (e.key === 'ArrowDown' ? 1 : -1) + men.items.length) % men.items.length;
      renderMention();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault(); e.stopImmediatePropagation();
      pickMention();
    } else if (e.key === 'Escape') {
      e.preventDefault(); e.stopImmediatePropagation();
      hideMention();
    }
  }, true);

  // Inline edit
  $('inline-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitInline(); }
  });
  api.onInlineToken(onInlineToken);

  // Preview
  $('preview-toggle').onclick = () => togglePreview();
  $('preview-hide').onclick = () => togglePreview(false);
  $('preview-reload').onclick = () => loadPreview();
  $('preview-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); loadPreview(); saveUi(); } });
  $('preview-resizer').addEventListener('mousedown', (down) => {
    down.preventDefault();
    const pane = $('preview');
    const startX = down.clientX;
    const startW = pane.getBoundingClientRect().width;
    const maxW = $('work-row').getBoundingClientRect().width - 200;
    const move = (m) => { pane.style.width = `${Math.max(240, Math.min(maxW, startW - (m.clientX - startX)))}px`; };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
  // While any divider is being dragged, stop the preview page from swallowing the mouse.
  document.addEventListener('mousedown', (e) => {
    if (e.target instanceof Element && e.target.closest('.resizer, #term-resizer, #preview-resizer')) document.body.classList.add('dragging-pane');
  }, true);
  window.addEventListener('mouseup', () => document.body.classList.remove('dragging-pane'), true);

  // Rules file
  $('rules-open').onclick = async () => {
    if (!hasFolder) return notice('Open a folder first.');
    try {
      const p = await api.openRules();
      filesChanged();
      await refreshTree();
      await openFile(p);
    } catch (e) { notice(cleanError(e), 'error'); }
  };

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (pal) { e.preventDefault(); e.stopPropagation(); closePalette(); }
      else if (!$('ctx').hidden) { e.preventDefault(); hideMenu(); }
      else if (inl) { e.preventDefault(); e.stopPropagation(); cancelInline(); }
      return;
    }
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (e.target instanceof Element && e.target.closest('#terminal')) return;
    const k = e.key.toLowerCase();
    const run = (fn) => { e.preventDefault(); e.stopPropagation(); fn(); };
    if (k === 'p' && e.shiftKey) run(openCommands);
    else if (k === 'p' && !e.shiftKey) run(goToFile);
    else if (k === 'f' && e.shiftKey) run(searchProject);
    else if (k === 'k' && !e.shiftKey) run(startInline);
  }, true);
}

Object.assign(window.__ui, {
  goToFile, searchProject, startInline, submitInline, togglePreview, showTreeMenu, ask,
  closePalette, projectFiles, matchFiles, getInline: () => inl, getPreview: () => pv,
});

// ---------- chat history ----------

function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}

// Redraw the chat panel from whichever chat is open now.
async function reloadChat() {
  const s = await api.sessionGet();
  clearChat();
  if (!s) return;
  replaying = true;
  try {
    for (const item of s.transcript) {
      if (item.type === 'user') append(userBubble(item.text, item.checkpoint));
      else handleEvent(item);
    }
    if (s.busy) setBusy(true); else finishRun();
  } finally {
    replaying = false;
  }
  setChanges(await api.changesList());
  scrollDown();
  refreshContext();
}

async function toggleHistory(show) {
  const panel = $('history');
  const want = show ?? panel.hidden;
  if (!want) { panel.hidden = true; return; }
  if (!hasFolder) return notice('Open a folder first.');
  const chats = await api.chatsList();
  panel.textContent = '';
  const real = chats.filter((c) => c.messages > 0);
  const exp = el('button', 'ghost hexport', 'Export the open chat as a log file…');
  exp.title = 'Saves everything in this chat, including the briefs sent to the coder and any failed steps, as a readable file';
  exp.onclick = async () => {
    panel.hidden = true;
    try { const p = await api.chatsExport(); if (p) notice('Chat log saved to ' + p); } catch (err) { notice(cleanError(err), 'error'); }
  };
  panel.append(exp);
  if (!real.length) panel.append(el('div', 'pempty', 'No chats in this project yet. Chats are kept here when you start a new one.'));
  for (const c of real) {
    const row = el('div', `hrow${c.active ? ' active' : ''}`);
    const text = el('div', 'htext');
    text.append(el('div', 'htitle', c.title), el('div', 'hsub', `${c.messages} message${c.messages === 1 ? '' : 's'} · ${ago(c.updatedAt)}${c.active ? ' · open now' : ''}`));
    const del = el('button', 'ghost', 'Delete');
    del.title = 'Delete this chat for good';
    del.onclick = async (e) => {
      e.stopPropagation();
      if (!(await uiConfirm({ title: 'Delete this chat?', body: `"${c.title}" will be deleted for good.`, ok: 'Delete', danger: true }))) return;
      try { await api.chatsDelete(c.id); if (c.active) await reloadChat(); await toggleHistory(true); } catch (err) { notice(cleanError(err), 'error'); }
    };
    row.append(text, del);
    row.onclick = async () => {
      try { await api.chatsOpen(c.id); panel.hidden = true; await reloadChat(); } catch (err) { panel.hidden = true; notice(cleanError(err), 'error'); }
    };
    panel.append(row);
  }
  panel.hidden = false;
}

// ---------- context meter and compacting ----------

function updateMeter(info) {
  if (!info) return;
  const pct = Math.min(100, Math.round((info.used / info.limit) * 100));
  const m = $('ctx-meter');
  m.textContent = `Context ${pct}%`;
  m.classList.toggle('warn', pct >= 50);
  $('ctx-fill').style.width = `${pct}%`;
  $('ctx-bar').classList.toggle('warn', pct >= 50);
  m.title = `This chat is using about ${info.used.toLocaleString()} of the model's ${info.limit.toLocaleString()} tokens of memory. TGTHR summarises the chat automatically when it passes 60%. Compact does it now.`;
  $('compact').disabled = info.turns < 1;
}
async function refreshContext() {
  try { updateMeter(await api.contextGet()); } catch { /* no folder open */ }
}
async function compactNow() {
  if (busy) return notice('Wait for the assistant to finish, then compact.');
  if (String(effectiveMode()).startsWith('agent:')) return notice('Compact is not needed with a subscription plan: it manages its own memory.');
  const btn = $('compact');
  btn.disabled = true;
  btn.textContent = 'Compacting…';
  try {
    const res = await api.compact(effectiveMode());
    notice(res.done ? 'Chat compacted: the earlier conversation was replaced by a summary to free up space. Your project files were not touched.' : 'There is nothing to compact yet.');
    updateMeter(res);
  } catch (e) {
    notice(`Could not compact: ${cleanError(e)}`, 'error');
  } finally {
    btn.textContent = 'Compact';
    refreshContext();
  }
}

// ---------- auto-save ----------

let autoSave = true;
try { autoSave = localStorage.getItem('spark.autosave') !== 'off'; } catch { /* storage unavailable */ }
const autoTimers = new Map();
let savedTimer = null;

function noteSaved() {
  $('save-status').textContent = 'Saved';
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { $('save-status').textContent = ''; }, 1600);
}

function updateSaveUi() {
  $('autosave-toggle').textContent = autoSave ? 'Auto-save on' : 'Auto-save off';
  $('autosave-toggle').classList.toggle('on', autoSave);
  const t = tabs.get(activePath);
  $('save-btn').hidden = !(t && isDirty(t) && !review);
}

const agentIsWriting = (path) => agentTyping.has(path) || [...live.values()].some((s) => s.path === path);

// Save a moment after the user stops typing. Only the user's own typing counts: text the
// assistant is streaming into the editor is saved by the assistant when it is complete.
function scheduleAutoSave(t) {
  if (!autoSave || restoring || t.isNew) return;
  if (!userIsTypingIn(t)) return;
  if (inl && inl.running) return;
  clearTimeout(autoTimers.get(t.path));
  autoTimers.set(t.path, setTimeout(async () => {
    autoTimers.delete(t.path);
    if (!autoSave || tabs.get(t.path) !== t || t.model.isDisposed() || !isDirty(t)) return;
    if (agentIsWriting(t.path) || (inl && inl.running)) return;
    try { await saveTab(t); } catch { $('save-status').textContent = 'Could not save'; }
  }, 900));
}

async function saveEverything() {
  if (!autoSave) return;
  for (const t of tabs.values()) {
    if (isDirty(t) && !t.isNew && !agentIsWriting(t.path) && !(inl && inl.running)) {
      try { await saveTab(t); } catch { /* reported on the next explicit save */ }
    }
  }
}

function initMore() {
  $('history-open').onclick = (e) => { e.stopPropagation(); toggleHistory(); };
  window.addEventListener('mousedown', (e) => {
    if (!$('history').hidden && !(e.target instanceof Element && e.target.closest('#history, #history-open'))) $('history').hidden = true;
  }, true);
  $('compact').onclick = compactNow;
  $('autosave-toggle').onclick = () => {
    autoSave = !autoSave;
    try { localStorage.setItem('spark.autosave', autoSave ? 'on' : 'off'); } catch { /* ignore */ }
    updateSaveUi();
    if (autoSave) saveEverything();
  };
  $('save-btn').onclick = () => saveTab(tabs.get(activePath)).catch((e) => notice(`Could not save: ${cleanError(e)}`, 'error'));
  window.addEventListener('blur', saveEverything); // switching to another app saves your work
  updateSaveUi();
  refreshContext();
}

Object.assign(window.__ui, { toggleHistory, reloadChat, compactNow, refreshContext, getAutoSave: () => autoSave });

// ---------- assistant commands shown in the terminal panel ----------

let aterm = null;
let atermFit = null;
let atermChain = Promise.resolve();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function switchTermTab(tab) {
  const agent = tab === 'agent';
  const problems = tab === 'problems';
  $('terminal').hidden = agent || problems;
  $('terminal-agent').hidden = !agent;
  $('problems').hidden = !problems;
  $('term-tab-shell').classList.toggle('on', !agent && !problems);
  $('term-tab-agent').classList.toggle('on', agent);
  $('term-tab-problems').classList.toggle('on', problems);
  $('term-restart').hidden = agent || problems;
  if (problems) return;
  if (agent) { try { atermFit?.fit(); } catch { /* not laid out yet */ } } else fitTerminal();
}

async function ensureAgentTerm() {
  if ($('terminal-panel').hidden) {
    const had = document.activeElement;
    await toggleTerminal(true);
    if (had && had !== document.body && typeof had.focus === 'function') had.focus(); // keep typing where you were
  }
  if (aterm) return;
  aterm = new window.Terminal({
    fontFamily: term.options.fontFamily,
    fontSize: term.options.fontSize,
    lineHeight: term.options.lineHeight,
    theme: term.options.theme,
    scrollback: 8000,
    convertEol: true,
    disableStdin: true,
    cursorBlink: false,
  });
  atermFit = new window.FitAddon.FitAddon();
  aterm.loadAddon(atermFit);
  aterm.open($('terminal-agent'));
  new ResizeObserver(() => { if (!$('terminal-agent').hidden) { try { atermFit.fit(); } catch { /* hidden */ } } }).observe($('terminal-agent'));
}

// Events arrive faster than the typing animation, so they are queued and shown in order.
function onCommandEvent(e) {
  atermChain = atermChain.then(async () => {
    if (e.phase === 'start') {
      await ensureAgentTerm();
      switchTermTab('agent');
      aterm.write(`\x1b[38;5;75m${$('project-name').textContent || 'project'}>\x1b[0m `);
      const delay = Math.min(16, 1200 / Math.max(1, e.command.length));
      for (const ch of e.command) { aterm.write(ch); await sleep(delay); }
      aterm.write('\r\n');
    } else if (e.phase === 'data') {
      aterm?.write(e.text);
    } else if (aterm) {
      const ok = e.code === 0;
      aterm.write(`\r\n\x1b[${ok ? '32' : '31'}m[${e.status}]\x1b[0m\r\n\r\n`);
    }
  }).catch(() => {});
}

// ---------- activity line: what the assistant is doing right now, and when it has finished ----------

let actStart = 0;
let actTimer = null;
const clock = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};

let liveText = '';
let liveWaiting = false;
function setActivity(text, waiting = false) {
  liveText = text;
  liveWaiting = waiting;
  paintActivity();
}

// ----- plan: the steps from the improved prompt, ticked off as the coder works -----
let plan = null; // { steps: [{ text, state: 'todo' | 'doing' | 'done' }] }
let planOpen = true;
try { planOpen = localStorage.getItem('spark.plan') !== 'closed'; } catch { /* keep the default */ }

function planFromBrief(text) {
  const m = /## Steps\n([\s\S]*?)(?:\n## |$)/.exec(String(text || ''));
  if (!m) return null;
  const steps = m[1].split('\n').map((l) => /^\d+\.\s+(.+)$/.exec(l.trim())).filter(Boolean).map((x) => ({ text: x[1], state: 'todo' }));
  if (steps.length < 2) return null; // a one-step plan adds nothing to the status line
  steps[0].state = 'doing';
  return { steps };
}

// Move the plan forward when the coder does something a later step describes. This is a best
// guess from the file or command involved: the coder does not report which step it is on.
function planAdvance(e) {
  if (!plan || plan.own) return; // an agent's own plan is updated by the agent
  const from = plan.steps.findIndex((s) => s.state !== 'done');
  if (from < 0) return;
  let hit = -1;
  if (e.type === 'tool' && e.args && e.args.path) {
    const base = String(e.args.path).split(/[\\/]/).pop().toLowerCase();
    const writes = e.name === 'edit_file' || e.name === 'write_file';
    for (let i = from; i < plan.steps.length; i++) {
      const t = plan.steps[i].text.toLowerCase();
      if (!t.includes(base)) continue;
      if (!writes && /^(in |edit|change|replace|update|add|write|create|make|set)\b/.test(t) && i > from) continue; // reading does not start an editing step early
      hit = i;
      break;
    }
  } else if (e.type === 'cmd') {
    for (let i = from; i < plan.steps.length; i++) if (/\b(run|test|install|execute|start|build|launch)\b/i.test(plan.steps[i].text)) { hit = i; break; }
  }
  if (hit < 0) return;
  plan.steps.forEach((s, i) => { if (i < hit) s.state = 'done'; });
  if (plan.steps[hit].state === 'todo') plan.steps[hit].state = 'doing';
  else if (e.type === 'cmd' || e.name === 'edit_file' || e.name === 'write_file') {
    // A second action on the step already in progress: treat it as finished and move to the next.
    plan.steps[hit].state = 'done';
    if (plan.steps[hit + 1]) plan.steps[hit + 1].state = 'doing';
  }
  paintActivity();
}

function paintActivity() {
  const running = !!(turn && !turn.outcome);
  const showPlan = !!plan && running;
  const done = plan ? plan.steps.filter((s) => s.state === 'done').length : 0;
  $('activity-text').textContent = showPlan && !liveWaiting ? `Plan · ${done} of ${plan.steps.length}` : liveText;
  $('activity').classList.toggle('waiting', liveWaiting);
  const toggle = $('plan-toggle');
  toggle.hidden = !showPlan;
  toggle.classList.toggle('closed', !planOpen);
  const box = $('activity-plan');
  box.hidden = !showPlan || !planOpen;
  if (box.hidden) return;
  box.textContent = '';
  for (const s of plan.steps) {
    const row = el('div', `plan-step ${s.state}`);
    row.append(el('i', 'plan-mark'), el('span', 'plan-text', s.text));
    if (s.state === 'doing' && liveText && !/^Plan /.test(liveText)) row.append(el('span', 'plan-live', liveText));
    box.append(row);
  }
}

function togglePlan() {
  planOpen = !planOpen;
  try { localStorage.setItem('spark.plan', planOpen ? 'open' : 'closed'); } catch { /* not remembered this time */ }
  paintActivity();
}

// ----- check: run the project's tests after the assistant changes files -----
let lastCheck = null;
function showCheck(state, text, result) {
  const box = $('activity-check');
  box.hidden = false;
  box.className = state;
  box.textContent = '';
  box.append(el('i', 'check-mark'), el('span', 'check-text', text));
  if (!result) return;
  lastCheck = result;
  const out = el('button', 'check-link', 'Show output');
  out.onclick = () => window.uiShow({ title: `${result.command}`, text: result.output });
  box.append(el('span', 'spacer'), out);
  if (!result.ok) {
    const fix = el('button', 'check-link fix', 'Fix it');
    fix.title = 'Send the failures to the assistant and ask it to fix them';
    fix.onclick = () => {
      if (busy) return notice('Wait for the assistant to finish first.');
      window.__ui.sendText(`The project check failed after your changes. Fix the failures, then run the check again.\n\nCommand: ${result.command}\n\nOutput (end):\n${result.output.slice(-3500)}`);
    };
    box.append(fix);
  }
}
function hideCheck() { $('activity-check').hidden = true; }

// asked: true when the user asked for it from the command palette (runs even if automatic checks are off).
async function runProjectCheck(asked = false) {
  let c;
  try { c = await api.checkGet(); } catch { return; }
  if (!c || !c.command) { if (asked) notice('TGTHR did not find a test command for this project. Set one in Settings, under Assistant.'); return; }
  if (!asked && !c.confirmed) {
    const ok = await window.uiConfirm({
      title: 'Run checks after changes?',
      body: [`TGTHR found this project's check: ${c.command}`, 'It can run each time the assistant changes files and show whether it passed. You can change this in Settings, under Assistant.'],
      ok: 'Run it',
      cancel: 'Not for this project',
    });
    c = await api.checkSet({ confirmed: true, enabled: ok });
  }
  if (!asked && !c.enabled) return;
  if (busy) return;
  $('activity').hidden = false;
  showCheck('running', `Running ${c.command}…`);
  let r = null;
  try { r = await api.checkRun(); } catch (e) { showCheck('fail', `Could not run the check: ${cleanError(e)}`); return; }
  if (!r) return hideCheck();
  showCheck(r.ok ? 'pass' : 'fail', r.summary, r);
}

// ----- thinking summary: the model's latest thought, in a line or two under the status line -----
let thought = '';
let thoughtOpen = false; // true while reasoning text is arriving
let thoughtsShown = true;
try { thoughtsShown = localStorage.getItem('spark.thoughts') !== 'hidden'; } catch { /* storage unavailable: keep the default */ }

// The last sentence or two of what the model is working out, short enough for two lines.
function thoughtSummary(text) {
  const clean = String(text).replace(/[*`#>]+/g, '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const parts = clean.split(/(?<=[.!?])\s+/); // sentences; dots inside names and URLs do not split
  let out = '';
  for (let i = parts.length - 1; i >= 0; i--) {
    const next = `${parts[i].trim()} ${out}`.trim();
    if (out && next.length > 140) break;
    out = next;
  }
  return out.length > 170 ? `…${out.slice(-170)}` : out;
}

function drawThought() {
  const has = !!thought.trim();
  const t = $('activity-toggle');
  t.hidden = !has;
  t.textContent = thoughtsShown ? 'Hide' : 'Show';
  t.title = thoughtsShown ? 'Hide the summary of what the model is thinking' : 'Show a short summary of what the model is thinking';
  const note = $('activity-note');
  note.hidden = !has || !thoughtsShown;
  if (!note.hidden) note.textContent = thoughtSummary(thought);
}

function thoughtEvent(e) {
  if (e.type === 'token' && e.kind === 'reasoning') {
    if (!thoughtOpen) { thought = ''; thoughtOpen = true; } // a new thought replaces the last one
    thought = (thought + e.text).slice(-1500);
    drawThought();
  } else if (e.type !== 'speed' && e.type !== 'context' && e.type !== 'usage') {
    thoughtOpen = false;
  }
}

// What happened during the current request, for the one-line summary shown when it ends.
let turn = null;
const newTurn = () => ({ edited: new Set(), read: new Set(), commands: 0, searches: 0, outcome: null, ms: null });
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function turnSummary(t) {
  const parts = [];
  if (t.edited.size) parts.push(`edited ${plural(t.edited.size, 'file', 'files')}`);
  else if (t.read.size) parts.push(`read ${plural(t.read.size, 'file', 'files')}`);
  if (t.commands) parts.push(`ran ${plural(t.commands, 'command', 'commands')}`);
  if (!parts.length && t.searches) parts.push(`searched ${plural(t.searches, 'time', 'times')}`);
  return parts.join(' · ');
}

function showSpeed(e) {
  const box = $('activity-speed');
  box.hidden = false;
  box.textContent = `${e.tps >= 100 ? Math.round(e.tps) : e.tps.toFixed(1)} tok/s`;
  box.title = e.live || e.basis === 'generation'
    ? 'Tokens written per second, as measured by the model running on this computer.'
    : 'Tokens written per second for the last request: the token count from the provider divided by the whole request time, including the wait before the first word.';
}

// The strip above the message box. While the assistant works it says what is happening right now;
// afterwards it keeps a short summary of what just ran.
function activityBusy(b) {
  clearInterval(actTimer);
  const box = $('activity');
  if (b) {
    turn = newTurn();
    plan = null;
    hideCheck();
    thought = ''; thoughtOpen = false; drawThought();
    box.hidden = false;
    box.className = 'busy';
    $('activity-speed').hidden = true;
    actStart = Date.now();
    setActivity('Thinking…');
    $('activity-time').textContent = '0s';
    actTimer = setInterval(() => { $('activity-time').textContent = clock(Date.now() - actStart); }, 1000);
    return;
  }
  if (!turn || !turn.outcome) { box.hidden = true; turn = null; return; } // a chat was switched or cleared
  thought = ''; drawThought(); // the finished line replaces the thinking summary
  const edited = turn.outcome === 'done' && turn.edited.size > 0;
  if (edited) setTimeout(() => runProjectCheck(false).catch(() => {}), 50);
  const took = clock(turn.ms ?? (Date.now() - actStart));
  const what = turnSummary(turn);
  box.className = turn.outcome;
  $('activity-time').textContent = took;
  setActivity(turn.outcome === 'done' ? (what ? `Done · ${what}` : 'Done')
    : turn.outcome === 'stopped' ? (what ? `Stopped by you · ${what}` : 'Stopped by you')
      : (what ? `Stopped by a problem · ${what}` : 'Stopped by a problem (see the message above)'));
  turn = null;
}

const ACT_VERB = { list_dir: 'Looking in', read_file: 'Reading', search: 'Searching for', edit_file: 'Editing', write_file: 'Writing', run_command: 'Running' };

function activityEvent(e) {
  if (e.type === 'token') setActivity(e.agent === 'coder' ? 'Coder is working…' : e.kind === 'reasoning' ? 'Classifier is thinking…' : 'Classifier is replying…');
  else if (e.type === 'coder_start') setActivity('Coder is starting…');
  else if (e.type === 'coder_end') setActivity('Classifier is wrapping up…');
  else if (e.type === 'tool_stream') { const p = [...live.values()].pop()?.path; setActivity(p ? `Coder is writing ${p}` : 'Coder is writing…'); }
  else if (e.type === 'tool' && e.phase === 'start') setActivity(`${ACT_VERB[e.name] || e.name} ${e.args.path ?? e.args.query ?? e.args.command ?? ''}`.trim());
  else if (e.type === 'cmd' && e.phase === 'start') setActivity(`Running ${e.command}`);
  else if (e.type === 'approval') setActivity(!e.kind || e.kind === 'command' ? 'Waiting for you to approve a command' : 'Waiting for your answer', true);
  else if (e.type === 'phase') setActivity(e.text);
  else if (e.type === 'brief_review') setActivity('Waiting for you to review the prompt', true);
  else if (e.type === 'brief') setActivity('Coder is starting…');
  if (e.type === 'speed') showSpeed(e);
  if (e.type === 'brief') { plan = planFromBrief(e.text); paintActivity(); }
  if (e.type === 'plan') {
    // An installed agent reports its own plan and keeps it up to date.
    const state = { completed: 'done', in_progress: 'doing' };
    plan = e.entries && e.entries.length ? { steps: e.entries.map((s) => ({ text: s.text, state: state[s.status] || 'todo' })), own: true } : null;
    paintActivity();
  }
  if ((e.type === 'tool' && e.phase === 'end' && e.ok !== false) || (e.type === 'cmd' && e.phase === 'end')) planAdvance(e);
  thoughtEvent(e);
  if (e.type === 'token' && e.kind === 'reasoning') return setActivity('Thinking');
  if (turn) {
    if (e.type === 'tool' && e.phase === 'end' && e.ok !== false) {
      const p = e.args && e.args.path;
      if ((e.name === 'edit_file' || e.name === 'write_file') && p) turn.edited.add(p);
      else if (e.name === 'read_file' && p) turn.read.add(p);
      else if (e.name === 'search') turn.searches++;
    }
    if (e.type === 'cmd' && e.phase === 'end') turn.commands++;
    if (e.type === 'done' || e.type === 'stopped' || e.type === 'error') { turn.outcome = e.type; if (typeof e.ms === 'number') turn.ms = e.ms; }
  }
  if (e.type === 'done' || e.type === 'stopped' || e.type === 'error') closeBriefCard();
}

function finishedLine(ms) {
  const line = el('div', 'msg finished');
  line.append(el('i', 'tick'), el('span', null, typeof ms === 'number' ? `Finished in ${clock(ms)}` : 'Finished'));
  append(line);
  scrollDown();
}

// ---------- temperature and power readout ----------

function showSensors(s) {
  const box = $('temps');
  if (!s || s.hottest === null) { box.hidden = true; return; }
  box.hidden = false;
  const t = Math.round(s.hottest);
  box.className = `temps${t >= tempHot() ? ' hot' : t >= tempWarm() ? ' warm' : ''}`;
  const parts = [`${t}°C`];
  if (s.power !== null) parts.push(`${Math.round(s.power)} W`);
  if (s.gpuLoad !== null) parts.push(`GPU ${Math.round(s.gpuLoad)}%`);
  if (s.memUsed !== null && s.memTotal) parts.push(`${(s.memUsed / 1024).toFixed(1)}/${Math.round(s.memTotal / 1024)} GB`);
  box.textContent = parts.join('  ·  ');
  const zones = Object.entries(s.zones || {}).map(([k, v]) => `${k}: ${v}°C`).join('\n');
  box.title = `Hottest sensor: ${t}°C${s.gpuTemp !== null ? `\nGPU (NVIDIA driver): ${Math.round(s.gpuTemp)}°C` : ''}${zones ? `\n\nWindows thermal zones\n${zones}` : ''}\n\nTurns amber at ${tempWarm()}°C and red at ${tempHot()}°C (change in Settings).`;
}

// Think only applies to the classifier model.
function syncModeUi() {
  const orch = $('use-orch').checked;
  for (const id of ['think', 'use-review']) {
    $(id).disabled = !orch;
    $(id).parentElement.style.opacity = orch ? '' : '0.45';
  }
}

function initMore2() {
  syncModeUi();
  $('term-tab-shell').onclick = async () => { switchTermTab('shell'); await toggleTerminal(true); term?.focus(); }; // starts the shell if Problems opened the panel
  $('term-tab-agent').onclick = async () => { await ensureAgentTerm(); switchTermTab('agent'); };
  api.onSensors(showSensors);
  api.sensorsGet().then(showSensors).catch(() => {});
}

Object.assign(window.__ui, { getAgentTerm: () => aterm, switchTermTab });

// ---------- improved prompt: review before it goes to the coder ----------

let briefCard = null;

function closeBriefCard() {
  briefCard?.remove();
  briefCard = null;
}

function showBriefReview(e) {
  closeBriefCard();
  const card = el('div', 'briefcard review');
  const ta = el('textarea');
  ta.value = e.text;
  ta.spellcheck = false;
  const grow = () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight + 2, 360)}px`; };
  ta.addEventListener('input', grow);
  const actions = el('div', 'actions');
  const cancel = el('button', 'ghost', 'Cancel');
  const send = el('button', 'primary', 'Send to coder');
  send.title = 'Ctrl+Enter';
  const answer = (ok) => { api.briefAnswer(e.id, ok, ta.value); closeBriefCard(); };
  cancel.onclick = () => answer(false);
  send.onclick = () => answer(true);
  ta.addEventListener('keydown', (k) => { if (k.key === 'Enter' && (k.ctrlKey || k.metaKey)) { k.preventDefault(); answer(true); } });
  actions.append(el('span', 'muted', 'Edit anything that is wrong, then send.'), el('span', 'spacer'), cancel, send);
  card.append(el('div', 'brieftitle', 'Improved prompt for the coder'), ta, actions);
  briefCard = card;
  append(card);
  grow();
  scrollDown();
  ta.focus();
  ta.setSelectionRange(0, 0);
  ta.scrollTop = 0;
}

// The prompt that was actually sent, kept in the chat (collapsed) for reference.
function showBrief(e) {
  closeBriefCard();
  const d = el('details', 'briefcard sent');
  d.append(el('summary', null, `Prompt sent to the coder${e.edited ? ' (edited by you)' : ''}`));
  d.append(el('pre', null, e.text));
  append(d);
}

// Hide or show the thinking summary; the choice is remembered.
function toggleThoughts() {
  thoughtsShown = !thoughtsShown;
  try { localStorage.setItem('spark.thoughts', thoughtsShown ? 'shown' : 'hidden'); } catch { /* not remembered this time */ }
  drawThought();
}
Object.assign(window.__ui, { toggleThoughts, thoughtSummary, togglePlan, openCommands, runProjectCheck, planFromBrief });
