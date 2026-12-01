'use strict';
/* global require, monaco, iconSvg */

const $ = (id) => document.getElementById(id);
const api = window.spark;
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

let lastUserKey = 0; // when the user last pressed a key, so the assistant does not switch files mid-typing
let atHome = false; // true while no project is open (TGTHR is working in its own folder)
let editor = null;
let diffEditor = null;
let hasFolder = false;
let activePath = null;
let review = null;            // { path, original, modified }
let busy = false;
let pendingChanges = [];
const tabs = new Map();       // path -> { path, model, saved, viewState }
const expanded = new Set();   // open folders in the tree

// ---------- small markdown renderer (escaped first, so model output cannot inject HTML) ----------

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const inline = (s) => s
  // A link to a file in the project ("[README.md](/path/to/README.md:12)") opens that file.
  .replace(/\[([^\]\n]+)\]\((?:&lt;((?!https?:|mailto:)[^\n]+?)&gt;|((?!https?:|mailto:|&lt;)[^)\s]+))\)/g, (_m, text, spaced, plain) => `<a class="flink" data-path="${spaced || plain}">${text}</a>`)
  .replace(/`([^`\n]+)`/g, '<code>$1</code>')
  .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
function md(src) {
  return src.split('```').map((part, i) => {
    if (i % 2 === 1) {
      const nl = part.indexOf('\n');
      const code = nl >= 0 ? part.slice(nl + 1) : part;
      return `<div class="code"><button class="copy" type="button" title="Copy to clipboard">Copy</button><pre><code>${esc(code.replace(/\n$/, ''))}</code></pre></div>`;
    }
    return part.split(/\n{2,}/).filter((p) => p.trim())
      .map((p) => `<p>${inline(esc(p.trim())).replace(/\n/g, '<br>')}</p>`).join('');
  }).join('');
}

// ---------- editor ----------

function initEditor() {
  monaco.editor.defineTheme('spark', {
    base: 'vs-dark',
    inherit: true,
    rules: [{ token: 'comment', foreground: '6b7280', fontStyle: 'italic' }],
    colors: {
      'editor.background': '#0d0e10',
      'editor.foreground': '#e4e6eb',
      'editorLineNumber.foreground': '#3b4049',
      'editorLineNumber.activeForeground': '#8b919c',
      'editor.lineHighlightBackground': '#14161a',
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': '#2b3a55',
      'editorCursor.foreground': '#8ab4ff',
      'editorIndentGuide.background1': '#1b1d22',
      'editorWidget.background': '#191b1f',
      'editorWidget.border': '#23262c',
      'scrollbarSlider.background': '#2a2e3580',
      'scrollbarSlider.hoverBackground': '#3a3f48',
      'diffEditor.insertedTextBackground': '#5fd39a26',
      'diffEditor.removedTextBackground': '#ff808026',
      'diffEditor.insertedLineBackground': '#5fd39a14',
      'diffEditor.removedLineBackground': '#ff808014',
    },
  });
  const common = {
    theme: 'spark',
    automaticLayout: true,
    fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, monospace',
    fontSize: 13,
    lineHeight: 21,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    renderLineHighlight: 'line',
    padding: { top: 12 },
    smoothScrolling: true,
    overviewRulerBorder: false,
    inlineSuggest: { enabled: true },
  };
  editor = monaco.editor.create($('editor'), { ...common, model: null });
  diffEditor = monaco.editor.createDiffEditor($('diff'), { ...common, readOnly: true, renderSideBySide: false, originalEditable: false, renderOverviewRuler: false, ignoreTrimWhitespace: false });
  diffEditor.onDidUpdateDiff(() => drawHunks());
  // TypeScript/JavaScript checking: understand JSX, and report syntax errors only. Without the
  // project's own type information, deeper checks would underline nearly every line.
  for (const d of [monaco.languages.typescript.typescriptDefaults, monaco.languages.typescript.javascriptDefaults]) {
    d.setCompilerOptions({
      ...d.getCompilerOptions(),
      jsx: monaco.languages.typescript.JsxEmit.Preserve,
      allowJs: true,
      allowNonTsExtensions: true,
      target: monaco.languages.typescript.ScriptTarget.ESNext,
    });
    d.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
  }
  editor.onDidChangeCursorPosition((e) => { $('status-pos').textContent = `Ln ${e.position.lineNumber}, Col ${e.position.column}`; });
  initAutocomplete();
}

// ---------- inline autocomplete ----------

let acEnabled = true;
let acUp = false;
let acSeq = 0;
try { acEnabled = localStorage.getItem('spark.autocomplete') !== 'off'; } catch { /* storage unavailable */ }

function renderAcToggle() {
  $('ac-label').textContent = acEnabled ? 'Autocomplete' : 'Autocomplete off';
  $('ac-toggle').title = !acEnabled ? 'Autocomplete is off. Click to turn it on.'
    : acUp ? 'Autocomplete is on. Press Tab to accept a suggestion. Click to turn it off.'
      : 'Autocomplete model is not reachable (port 8082). Click to turn autocomplete off.';
  $('dot-autocomplete').className = `dot ${!acEnabled ? '' : acUp ? 'up' : 'down'}`;
}

function initAutocomplete() {
  // Only real files (scheme "file"), never the review diff.
  monaco.languages.registerInlineCompletionsProvider({ scheme: 'file' }, {
    provideInlineCompletions: async (model, position, _context, token) => {
      const none = { items: [] };
      if (!acEnabled || !acUp) return none;
      const mine = ++acSeq;
      await new Promise((r) => setTimeout(r, 180)); // wait for a pause in typing
      if (token.isCancellationRequested || mine !== acSeq) return none;
      const text = model.getValue();
      const offset = model.getOffsetAt(position);
      const prefix = text.slice(Math.max(0, offset - 6000), offset);
      const suffix = text.slice(offset, offset + 2000);
      if (!prefix.trim()) return none;
      let out = '';
      try { out = await api.complete({ prefix, suffix }); } catch { return none; }
      if (token.isCancellationRequested || mine !== acSeq) return none;
      out = out.replace(/\s+$/, '');
      if (!out) return none;
      return {
        items: [{
          insertText: out,
          range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column),
        }],
      };
    },
    freeInlineCompletions() {},
  });
  $('ac-toggle').onclick = () => {
    acEnabled = !acEnabled;
    try { localStorage.setItem('spark.autocomplete', acEnabled ? 'on' : 'off'); } catch { /* ignore */ }
    renderAcToggle();
  };
  renderAcToggle();
}

// ---------- terminal ----------

let term = null;
let termFit = null;
let termRunning = false;

function initTerminal() {
  term = new window.Terminal({
    fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, monospace',
    fontSize: 13,
    lineHeight: 1.25,
    cursorBlink: true,
    scrollback: 5000,
    theme: {
      background: '#0d0e10', foreground: '#e4e6eb', cursor: '#8ab4ff', cursorAccent: '#0d0e10',
      selectionBackground: '#2b3a55',
      black: '#191b1f', red: '#ff8080', green: '#5fd39a', yellow: '#f0c674', blue: '#8ab4ff',
      magenta: '#c9a0ff', cyan: '#6fd6e0', white: '#c3c7cf',
      brightBlack: '#5d636e', brightRed: '#ffa0a0', brightGreen: '#8ae6b8', brightYellow: '#f7d98f',
      brightBlue: '#a9c8ff', brightMagenta: '#dbbdff', brightCyan: '#9be6ee', brightWhite: '#ffffff',
    },
  });
  termFit = new window.FitAddon.FitAddon();
  term.loadAddon(termFit);
  term.open($('terminal'));
  term.onData((d) => api.termInput(d));
  api.onTermData((d) => term.write(d));
  api.onTermExit(() => { termRunning = false; term.write('\r\n\x1b[90m[shell exited — press Restart for a new one]\x1b[0m\r\n'); });
  new ResizeObserver(() => fitTerminal()).observe($('terminal'));
  applyTerminalLook();
}

function fitTerminal() {
  if (!term || $('terminal-panel').hidden) return;
  try { termFit.fit(); if (termRunning) api.termResize(term.cols, term.rows); } catch { /* panel not laid out yet */ }
}

async function startShell() {
  try {
    termRunning = true;
    await api.termStart(term.cols, term.rows);
  } catch (e) {
    termRunning = false;
    term.write(`\r\n\x1b[31m${cleanError(e)}\x1b[0m\r\n`);
  }
}

async function toggleTerminal(show) {
  const panel = $('terminal-panel');
  const want = show ?? panel.hidden;
  panel.hidden = !want;
  $('term-resizer').hidden = !want;
  $('term-toggle').classList.toggle('on', want);
  if (!want) { if (activePath && !review) editor.focus(); return; }
  if (!term) initTerminal();
  if (show === undefined && typeof switchTermTab === 'function' && !$('problems').hidden) switchTermTab('shell');
  fitTerminal();
  if (!termRunning) await startShell();
  if ($('problems').hidden) term.focus();
}

async function restartTerminal() {
  if (!term) return toggleTerminal(true);
  term.reset();
  fitTerminal();
  await startShell();
  term.focus();
}

function initTermResizer() {
  const r = $('term-resizer');
  r.addEventListener('mousedown', (down) => {
    down.preventDefault();
    const panel = $('terminal-panel');
    const startY = down.clientY;
    const startH = panel.getBoundingClientRect().height;
    const maxH = $('center').getBoundingClientRect().height - 140;
    r.classList.add('dragging');
    const move = (m) => { panel.style.height = `${Math.max(100, Math.min(maxH, startH + (startY - m.clientY)))}px`; };
    const up = () => { r.classList.remove('dragging'); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}

function showCenter(which) { // 'editor' | 'diff' | 'welcome'
  $('editor').style.visibility = which === 'editor' ? 'visible' : 'hidden';
  $('diff').hidden = which !== 'diff';
  $('welcome').hidden = which !== 'welcome';
  $('review-bar').hidden = which !== 'diff';
}

const isDirty = (t) => t.model.getAlternativeVersionId() !== t.saved;

function renderTabs() {
  const bar = $('tabs');
  bar.textContent = '';
  for (const t of tabs.values()) {
    const tab = el('div', `tab${t.path === activePath && !review ? ' active' : ''}${isDirty(t) ? ' dirty' : ''}`);
    tab.title = t.path;
    tab.append(el('span', null, t.path.split('/').pop()));
    const close = el('button', 'close', isDirty(t) ? '●' : '×');
    close.title = 'Close';
    close.onclick = (e) => { e.stopPropagation(); closeTab(t.path); };
    tab.append(close);
    tab.onclick = () => activate(t.path);
    tab.oncontextmenu = (ev) => showTabMenu(ev, t);
    bar.append(tab);
  }
  if (typeof updateSaveUi === 'function') updateSaveUi();
  if (typeof decorateTabs === 'function') decorateTabs();
  if (typeof familiarTabs === 'function') familiarTabs();
}

function markTree() {
  document.querySelectorAll('#tree .row.active').forEach((r) => r.classList.remove('active'));
  if (!activePath) return;
  for (const r of document.querySelectorAll('#tree .row')) if (r.dataset.path === activePath) r.classList.add('active');
}

function activate(path, focus = true) {
  const t = tabs.get(path);
  if (!t) return;
  if (review) closeReview(false);
  const cur = tabs.get(activePath);
  if (cur && editor.getModel() === cur.model) cur.viewState = editor.saveViewState();
  activePath = path;
  editor.setModel(t.model);
  if (t.viewState) editor.restoreViewState(t.viewState);
  showCenter('editor');
  if (focus) editor.focus();
  $('status-file').textContent = path;
  renderTabs();
  markTree();
  saveUi();
}

// ---------- session: remember open tabs and the chat between runs ----------

let restoring = false;
let replaying = false;
let uiTimer = null;
function saveUi() {
  if (restoring || !hasFolder) return;
  clearTimeout(uiTimer);
  uiTimer = setTimeout(() => {
    api.sessionSetUi({ tabs: [...tabs.keys()], activePath, think: $('think').checked, orchestrator: $('use-orch').checked, review: $('use-review').checked, mode: typeof chatMode === 'string' ? chatMode : 'local', ...previewState() }).catch(() => {});
  }, 400);
}

async function restoreSession() {
  const s = await api.sessionGet();
  clearChat();
  if (!s) return;
  restoring = true;
  try {
    $('think').checked = !!s.ui.think;
    $('use-orch').checked = !!s.ui.orchestrator;
    $('use-review').checked = !!s.ui.review;
    // The last model picked is used everywhere; a plan picked in setup or the menu is remembered across
    // folders. Otherwise use what this project was last set to.
    let remembered = '';
    try { remembered = localStorage.getItem('spark.agentMode') || ''; } catch { /* not available */ }
    chatMode = /^agent:/.test(remembered) ? remembered : s.ui.mode === 'cloud' ? 'cloud' : 'local';
    syncMode();
    syncModeUi();
    await applyPreviewState(s.ui);
    replaying = true;
    for (const item of s.transcript) {
      if (item.type === 'user') append(userBubble(item.text, item.checkpoint));
      else handleEvent(item);
    }
    if (s.busy) setBusy(true); else finishRun();
    replaying = false;
    scrollDown();
    for (const p of s.ui.tabs || []) await openFile(p, true);
    if (s.ui.activePath && tabs.has(s.ui.activePath)) activate(s.ui.activePath);
  } finally {
    replaying = false;
    restoring = false;
  }
}

// ---------- model setup panel ----------

const gb = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;

function renderSetup(s) {
  const all = Object.values(s.models);
  const waiting = all.filter((m) => m.state !== 'ready');
  $('setup').hidden = waiting.length === 0;
  if (!waiting.length) return;
  const missing = all.filter((m) => m.state === 'missing');
  const failed = all.some((m) => m.state === 'error');
  $('setup-title').textContent = s.downloading ? 'Downloading models' : missing.length ? 'Models needed' : failed ? 'Model problem' : 'Starting models';
  const rows = $('setup-rows');
  rows.textContent = '';
  for (const m of waiting) {
    const row = el('div', 'setup-row');
    const state = el('span', 'state');
    if (m.state === 'checking') state.textContent = 'Checking…';
    else if (m.state === 'starting') state.textContent = 'Loading into memory…';
    else if (m.state === 'missing') state.textContent = `Not downloaded · ${gb(m.bytes)}`;
    else if (m.state === 'downloading') state.textContent = `${Math.floor(((m.received || 0) / m.bytes) * 100)}% of ${gb(m.bytes)}`;
    else { state.textContent = m.message || 'Something went wrong.'; state.classList.add('bad'); }
    row.append(el('span', null, m.label), state);
    if (m.state === 'downloading') {
      const bar = el('div', 'bar');
      const fill = el('i');
      fill.style.width = `${Math.min(100, ((m.received || 0) / m.bytes) * 100)}%`;
      bar.append(fill);
      row.append(bar);
    }
    rows.append(row);
  }
  const need = missing.reduce((n, m) => n + m.bytes, 0);
  $('setup-download').hidden = !missing.length || s.downloading;
  $('setup-download').textContent = `Download ${gb(need)}`;
  $('setup-cancel').hidden = !s.downloading;
  $('setup-retry').hidden = !failed || s.downloading;
  $('setup-note').textContent = missing.length && !s.downloading ? 'One-time download.' : '';
}

function createTab(path, content, isNew = false) {
  const uri = monaco.Uri.parse(`file:///${encodeURI(path)}`);
  monaco.editor.getModel(uri)?.dispose();
  const model = monaco.editor.createModel(content, undefined, uri);
  const t = { path, model, saved: model.getAlternativeVersionId(), viewState: null, isNew };
  model.onDidChangeContent(() => { renderTabs(); scheduleAutoSave(t); });
  tabs.set(path, t);
  return t;
}

async function openFile(path, quiet = false, focus = true) {
  if (tabs.has(path)) return activate(path, focus);
  let content;
  try { content = await api.readFile(path); } catch (e) { if (!quiet) notice(cleanError(e), 'error'); return; }
  if (tabs.has(path)) return activate(path, focus); // opened meanwhile
  createTab(path, content);
  activate(path, focus);
}

// ---------- live view: follow the agent and show its edits as they are written ----------

const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
const live = new Map(); // tool-call index within the current coder message -> state
let liveDecor = null;

// Read one string field out of JSON that is still arriving. Returns { value, done } or null.
function partialField(raw, key) {
  const m = new RegExp(`"${key}"\\s*:\\s*"`).exec(raw);
  if (!m) return null;
  let i = m.index + m[0].length;
  let out = '';
  while (i < raw.length) {
    const c = raw[i];
    if (c === '"') return { value: out, done: true };
    if (c === '\\') {
      const n = raw[i + 1];
      if (n === undefined) break;
      if (n === 'u') {
        const hex = raw.slice(i + 2, i + 6);
        if (hex.length < 4) break;
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        continue;
      }
      out += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' })[n] ?? n;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return { value: out, done: false };
}

// Bring a file to the front without taking keyboard focus away from the chat box.
async function followFile(path, createIfMissing = false) {
  if (replaying || !path) return;
  if (!tabs.has(path)) {
    await openFile(path, true, false);
    if (!tabs.has(path) && createIfMissing) createTab(path, '', true);
  }
  const typing = !review && editor && editor.hasTextFocus() && Date.now() - lastUserKey < 6000;
  if (tabs.has(path) && (activePath !== path || review) && !typing) activate(path, false);
}

function markLive(model, from, to) {
  if (editor.getModel() !== model) return;
  const a = model.getPositionAt(from);
  const b = model.getPositionAt(to);
  if (!liveDecor) liveDecor = editor.createDecorationsCollection();
  liveDecor.set([{ range: new monaco.Range(a.lineNumber, 1, b.lineNumber, 1), options: { isWholeLine: true, className: 'live-line' } }]);
  editor.revealPositionInCenterIfOutsideViewport(b);
}

async function liveUpdate(e) {
  let s = live.get(e.index);
  if (!s) { s = { name: e.name, raw: '', tab: null, shown: null }; live.set(e.index, s); }
  s.raw += e.text;
  if (s.running) { s.again = true; return; } // one step at a time; catch up afterwards
  s.running = true;
  try {
    do { s.again = false; await liveStep(s); } while (s.again);
  } catch (err) {
    s.failed = true;
    console.error('live view', err);
  } finally {
    s.running = false;
  }
}

async function liveStep(s) {
  if (s.failed) return;
  if (!s.tab) {
    const p = partialField(s.raw, 'path');
    if (!p || !p.done) return;
    s.path = normPath(p.value);
    await followFile(s.path, true);
    s.tab = tabs.get(s.path);
    if (!s.tab) { s.failed = true; return; }
    s.tab.model.setEOL(monaco.editor.EndOfLineSequence.LF); // so text offsets match what the model sends
    s.base = s.tab.model.getValue();
  }
  const model = s.tab.model;
  if (model.isDisposed()) { s.failed = true; return; }

  if (s.name === 'write_file') {
    const c = partialField(s.raw, 'content');
    if (!c) return;
    const text = c.value.replace(/\r\n/g, '\n');
    if (s.shown !== null && text.startsWith(s.shown)) {
      const add = text.slice(s.shown.length);
      if (add) {
        const end = model.getFullModelRange().getEndPosition();
        model.applyEdits([{ range: monaco.Range.fromPositions(end), text: add }]);
      }
    } else {
      model.setValue(text);
    }
    s.shown = text;
    markLive(model, 0, text.length);
    return;
  }

  // edit_file: wait for the text being replaced, then swap in the new text as it arrives.
  const o = partialField(s.raw, 'old_string');
  if (!o || !o.done) return;
  const n = partialField(s.raw, 'new_string');
  if (!n) return;
  if (s.at === undefined) {
    const old = o.value.replace(/\r\n/g, '\n');
    const at = old ? s.base.indexOf(old) : -1;
    if (at < 0) { s.failed = true; return; } // the coder got it wrong; it will be told and retry
    s.at = at;
    s.len = old.length;
  }
  const text = n.value.replace(/\r\n/g, '\n');
  model.applyEdits([{ range: monaco.Range.fromPositions(model.getPositionAt(s.at), model.getPositionAt(s.at + s.len)), text }]);
  s.len = text.length;
  markLive(model, s.at, s.at + text.length);
}

// An installed agent writes files itself, so there is no stream of text to follow. When it has
// changed a file, open it and write the new part in over a moment, the way a local model's edit
// appears, then settle on exactly what is on disk.
const agentTyping = new Set(); // files being shown this way (nothing saves them meanwhile)
const agentEdits = new Map();  // path -> the run in progress, so a second change waits its turn
function showAgentEdit(path, before, after) {
  const prev = agentEdits.get(path) || Promise.resolve();
  const run = prev.then(() => playAgentEdit(path, before, after)).catch(() => {});
  agentEdits.set(path, run);
  run.finally(() => { if (agentEdits.get(path) === run) agentEdits.delete(path); });
}
async function playAgentEdit(path, before, after) {
  if (typeof after !== 'string') { await followFile(path); return liveSettle(path); } // deleted, too large, or not text
  await followFile(path, true);
  const t = tabs.get(path);
  if (!t || t.model.isDisposed()) return liveSettle(path);
  const old = String(before || '').replace(/\r\n/g, '\n');
  const next = after.replace(/\r\n/g, '\n');
  if (old !== next) {
    agentTyping.add(path);
    try {
      t.model.setEOL(monaco.editor.EndOfLineSequence.LF);
      // Keep what is unchanged at the start and end; write in only the part that differs.
      let a = 0;
      const max = Math.min(old.length, next.length);
      while (a < max && old[a] === next[a]) a++;
      let b = 0;
      while (b < max - a && old[old.length - 1 - b] === next[next.length - 1 - b]) b++;
      const head = next.slice(0, a);
      const mid = next.slice(a, next.length - b);
      const tail = next.slice(next.length - b);
      // Start from the file as it was, with the replaced part taken out, then write the new part in.
      t.model.setValue(head + tail);
      if (mid.length) {
        // About 250 characters a second, never under a second or over seven, so it reads as writing.
        const total = Math.min(7000, Math.max(1000, mid.length * 4));
        const started = performance.now();
        let shownTo = 0;
        while (shownTo < mid.length) {
          if (tabs.get(path) !== t || t.model.isDisposed()) break;
          const want = Math.min(mid.length, Math.ceil(((performance.now() - started) / total) * mid.length));
          if (want > shownTo) {
            const at = t.model.getPositionAt(head.length + shownTo);
            t.model.applyEdits([{ range: monaco.Range.fromPositions(at), text: mid.slice(shownTo, want) }]);
            shownTo = want;
            markLive(t.model, head.length, head.length + shownTo);
          }
          await new Promise((r) => setTimeout(r, 16));
        }
      }
    } finally { agentTyping.delete(path); }
  }
  await liveSettle(path);
}

// After the edit has really been written (or refused), show exactly what is on disk.
async function liveSettle(path) {
  if (agentTyping.has(path)) return; // being written in right now; it settles itself when done
  const t = tabs.get(path);
  if (t) {
    try {
      const disk = await api.readFile(path);
      if (t.model.getValue() !== disk) {
        const view = editor.getModel() === t.model ? editor.saveViewState() : null;
        t.model.setValue(disk);
        if (view) editor.restoreViewState(view);
      }
      t.saved = t.model.getAlternativeVersionId();
      t.isNew = false;
      renderTabs();
    } catch {
      if (t.isNew) closeTab(path, true); // the file was never created
    }
  }
  filesChanged();
  previewChanged();
  refreshTree();
}

function closeTab(path, force = false) {
  const t = tabs.get(path);
  if (!t) return;
  if (!force && isDirty(t)) {
    uiConfirm({ title: 'Discard unsaved changes?', body: `${path} has changes that have not been saved.`, ok: 'Discard', cancel: 'Keep editing', danger: true })
      .then((ok) => { if (ok) closeTab(path, true); });
    return;
  }
  const order = [...tabs.keys()];
  const idx = order.indexOf(path);
  tabs.delete(path);
  if (activePath === path) {
    activePath = null;
    editor.setModel(null);
    const next = order[idx + 1] || order[idx - 1];
    if (next) activate(next);
    else { showCenter('welcome'); $('status-file').textContent = ''; $('status-pos').textContent = ''; }
  }
  t.model.dispose();
  renderTabs();
  markTree();
  saveUi();
}

async function saveTab(t) {
  if (!t || !isDirty(t)) return;
  if (agentIsWriting(t.path)) return; // the buffer is mid-way through an edit; it settles to the real file when that ends
  await api.writeFile(t.path, t.model.getValue());
  t.saved = t.model.getAlternativeVersionId();
  renderTabs();
  previewChanged();
  noteSaved();
}
async function saveAll() { for (const t of tabs.values()) await saveTab(t); }

// Reload open tabs from disk after accepted edits.
async function reloadTabs(paths) {
  for (const p of paths) {
    const t = tabs.get(p);
    if (!t) continue;
    try {
      t.model.setValue(await api.readFile(p));
      t.saved = t.model.getAlternativeVersionId();
    } catch { /* file may have been removed */ }
  }
  renderTabs();
}

// ---------- file tree ----------

async function loadDir(container, rel, depth) {
  let entries;
  try { entries = await api.listDir(rel); } catch (e) { container.textContent = ''; container.append(el('div', 'tree-empty', cleanError(e))); return; }
  container.textContent = '';
  if (!entries.length && depth === 0) container.append(el('div', 'tree-empty', 'This folder is empty.'));
  for (const e of entries) {
    const row = el('div', `row${e.dir ? ' dir' : ''}`);
    row.style.paddingLeft = `${8 + depth * 14}px`;
    row.dataset.path = e.path;
    row.title = `${e.path}\nRight-click for more`;
    row.oncontextmenu = (ev) => showTreeMenu(ev, e);
    const chev = el('span', 'chev');
    if (e.dir) chev.innerHTML = iconSvg('chevron');
    row.append(chev, el('span', 'label', e.name));
    decorateRow(row, e);
    container.append(row);
    if (!e.dir) { row.onclick = () => openFile(e.path); continue; }
    const kids = el('div');
    kids.hidden = true;
    container.append(kids);
    const setOpen = async (open) => {
      row.classList.toggle('open', open);
      kids.hidden = !open;
      if (open) { expanded.add(e.path); await loadDir(kids, e.path, depth + 1); } else expanded.delete(e.path);
    };
    row.onclick = () => setOpen(!row.classList.contains('open'));
    if (expanded.has(e.path)) await setOpen(true);
  }
}
let treeRun = null;
let treeAgain = false;
function refreshTree() {
  if (treeRun) { treeAgain = true; return treeRun; }
  treeRun = (async () => {
    do {
      treeAgain = false;
      if (!hasFolder) return;
      await loadDir($('tree'), '', 0);
      markTree();
    } while (treeAgain);
  })().catch(() => {}).finally(() => { treeRun = null; });
  return treeRun;
}

// Files changed outside the editor (a git pull, a formatter, a command the assistant ran): bring
// every open tab that has no unsaved typing up to date, so stale text is never saved over them.
let tabsRefreshing = false;
async function refreshCleanTabs() {
  if (tabsRefreshing || replaying || !hasFolder) return;
  tabsRefreshing = true;
  try {
    for (const t of [...tabs.values()]) {
      if (t.isNew || isDirty(t) || agentIsWriting(t.path) || t.model.isDisposed()) continue;
      let disk;
      try { disk = await api.readFile(t.path); } catch { continue; } // removed or unreadable: leave the tab as it is
      if (tabs.get(t.path) !== t || isDirty(t) || agentIsWriting(t.path)) continue;
      if (t.model.getValue() === disk) continue;
      const view = editor.getModel() === t.model ? editor.saveViewState() : null;
      t.model.setValue(disk);
      t.saved = t.model.getAlternativeVersionId();
      if (view) editor.restoreViewState(view);
    }
    renderTabs();
  } finally { tabsRefreshing = false; }
}

async function applyState(state) {
  hasFolder = !!state.root;
  atHome = !!state.home;
  $('project-name').textContent = state.name || '';
  $('project-name').hidden = true; // the title bar shows only the product name; the folder is shown above the files
  $('close-project').hidden = !hasFolder || atHome; // TGTHR's own folder is not a project to close
  const where = $('reveal-folder');
  where.hidden = !hasFolder;
  // Shown as "parent / name": enough to tell projects apart without the whole path.
  const parts = hasFolder ? String(state.root).split(/[\\/]+/).filter(Boolean) : [];
  $('ph-where').textContent = parts.length > 1 ? `${parts[parts.length - 2]} / ${parts[parts.length - 1]}` : parts[0] || '';
  where.title = hasFolder ? `${state.root}\nClick to open this folder` : '';
  $('new-file').hidden = !hasFolder;
  $('open-folder').hidden = false;
  if (typeof renderRecents === 'function') renderRecents();
  document.title = state.name ? `${state.name} — TGTHR` : 'TGTHR';
  $('welcome-text').textContent = !hasFolder ? 'Open a folder to start.' : atHome ? 'No project is open. Open a folder, or ask the assistant on the right.' : 'Pick a file on the left, or ask the assistant on the right.';
  $('welcome-open').hidden = hasFolder;
  if (!hasFolder) { $('tree').textContent = ''; $('tree').append(el('div', 'tree-empty', 'No folder open.')); return; }
  await refreshTree();
}

// Close every open file and show the welcome screen.
function closeAllTabs() {
  for (const t of tabs.values()) t.model.dispose();
  tabs.clear();
  activePath = null;
  editor.setModel(null);
  if (review) closeReview(false);
  showCenter('welcome');
  renderTabs();
  saveUi();
}

// Close the project: go back to TGTHR's own folder and the first screen.
async function closeProject() {
  if (busy) return notice('The assistant is still working. Wait for it to finish, or stop it, then close the project.');
  const state = await api.getState();
  if (state.home) return;
  const info = await api.settingsGet();
  await openFolder(info.defaultFolder); // asks about unsaved changes
  if ((await api.getState()).home) closeAllTabs();
}

async function openFolder(path) {
  if (busy) return notice('The assistant is still working. Wait for it to finish, or stop it, then switch folders.');
  if ([...tabs.values()].some(isDirty) && !(await uiConfirm({ title: 'Open another folder?', body: 'You have unsaved changes. They will be lost if you switch folders now.', ok: 'Open anyway', cancel: 'Stay here', danger: true }))) return;
  const before = (await api.getState()).root;
  const state = typeof path === 'string' ? await api.openFolderPath(path) : await api.openFolder();
  if (!state.root || state.root === before) return;
  for (const t of tabs.values()) t.model.dispose();
  tabs.clear();
  expanded.clear();
  activePath = null;
  editor.setModel(null);
  if (review) closeReview(false);
  showCenter('welcome');
  renderTabs();
  await applyState(state);
  setChanges(await api.changesList());
  await restoreSession();
  refreshContext();
  // The old shell was closed with the old folder; start one in the new folder if the panel is showing.
  termRunning = false;
  if (term && !$('terminal-panel').hidden) await restartTerminal();
  else term?.reset();
}

// ---------- chat ----------

let stream = null;      // current streaming bubble: { agent, el, text, think }
let coderCard = null;   // { root, body, state }
const toolRows = new Map();

const messagesEl = () => $('messages');
function scrollDown() { const m = messagesEl(); m.scrollTop = m.scrollHeight; }
function nearBottom() { const m = messagesEl(); return m.scrollHeight - m.scrollTop - m.clientHeight < 80; }
function append(node, agent) {
  const stick = nearBottom();
  $('chat-empty')?.remove();
  (agent === 'coder' && coderCard ? coderCard.body : messagesEl()).append(node);
  if (stick) scrollDown();
  return node;
}
function notice(text, kind = 'notice') { append(el('div', `msg ${kind}`, text)); scrollDown(); }
const cleanError = (e) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

function clearChat() {
  stream = null; coderCard = null; toolRows.clear();
  const m = messagesEl();
  m.textContent = '';
  const empty = el('div'); empty.id = 'chat-empty';
  empty.append(el('p', null, 'Ask about your code or describe a change.'),
    el('p', 'muted', 'The classifier turns your message into a clear prompt, and the coder carries it out. You watch the edits being written into your project, and can undo any of them.'));
  m.append(empty);
}

function setBusy(b) {
  busy = b;
  $('send').hidden = b;
  $('stop').hidden = !b;
  activityBusy(b && !replaying);
}

const TOOL_VERB = { list_dir: 'Listed', read_file: 'Read', search: 'Searched for', run_command: 'Ran', edit_file: 'Edited', write_file: 'Wrote' };

function endStream() {
  if (!stream) return;
  stream.think?.remove();
  if (!stream.text.trim()) stream.el.remove();
  stream = null;
}

function handleEvent(e) {
  if (!replaying) activityEvent(e);
  switch (e.type) {
    case 'cmd': if (!replaying) { onCommandEvent(e); if (e.phase === 'end') refreshCleanTabs(); } break;
    case 'token': {
      if (!stream || stream.agent !== e.agent) {
        endStream();
        stream = { agent: e.agent, el: append(el('div', 'msg assistant'), e.agent), text: '', think: null };
      }
      const stick = nearBottom();
      if (e.kind === 'reasoning') {
        // The model's thinking is not written into the chat: a short summary of it shows above the message box.
      } else {
        stream.text += e.text;
        stream.el.innerHTML = md(stream.text);
      }
      if (stick) scrollDown();
      break;
    }
    case 'message_end': endStream(); if (e.agent === 'coder') live.clear(); break;
    case 'tool_stream': if (!replaying) liveUpdate(e); break;
    case 'context': updateMeter(e); break;
    case 'retract': if (stream && stream.agent === e.agent) { stream.text = ''; stream.el.innerHTML = ''; } break;
    case 'brief_review': if (!replaying) showBriefReview(e); break;
    case 'brief': showBrief(e); break;
    case 'phase': break;
    case 'plan': break;
    case 'file_written':
      if (replaying) break;
      // One of a batch of files a command produced: it is in the list of changes, but no tab is opened for it.
      if (e.quiet) { if (tabs.has(normPath(e.path))) refreshCleanTabs(); refreshTree(); break; }
      showAgentEdit(normPath(e.path), e.before, e.after);
      break;
    case 'tool': {
      if (!replaying && e.args.path !== undefined) {
        const p = normPath(e.args.path);
        if (e.phase === 'start' && e.name === 'read_file') {
          followFile(p).then(() => {
            const line = parseInt(e.args.start_line, 10);
            if (line > 1 && activePath === p && !review) editor.revealLineNearTop(line);
          });
        }
        // An installed agent's change is written in by the file_written event that follows; settling here would cut across it.
        if (e.phase === 'end' && (e.name === 'edit_file' || e.name === 'write_file') && !e.external) liveSettle(p);
      }
      if (e.phase === 'start') {
        const row = el('div', 'tool running');
        const target = e.args.path ?? e.args.query ?? e.args.command ?? '';
        row.append(el('i', 'ico'), el('span', null, TOOL_VERB[e.name] || e.name), el('span', 'target', target === '' && e.name === 'list_dir' ? '/' : String(target)));
        toolRows.set(e.id, append(row, e.agent));
      } else {
        const row = toolRows.get(e.id);
        if (row) {
          row.classList.remove('running');
          if (!e.ok) {
            row.classList.add('failed');
            if (e.note) row.after(el('div', 'tool-note', e.note.replace(/^Error: /, '')));
          }
          toolRows.delete(e.id);
        }
      }
      break;
    }
    case 'coder_start': {
      endStream();
      const root = el('div', 'coder running');
      const head = el('div', 'coder-head');
      const state = el('span', 'state', 'working…');
      head.append(el('i', 'ico'), el('span', null, 'Coder'), state);
      const details = el('details');
      details.append(el('summary', null, `Brief from the classifier${e.files.length ? ` · ${e.files.length} file${e.files.length > 1 ? 's' : ''}` : ''}`));
      details.append(el('div', 'brief', `${e.task}${e.files.length ? `\n\nFiles: ${e.files.join(', ')}` : ''}`));
      const body = el('div', 'coder-body');
      root.append(head, details, body);
      append(root);
      coderCard = { root, body, state };
      scrollDown();
      break;
    }
    case 'coder_end': {
      endStream();
      if (coderCard) {
        coderCard.root.classList.remove('running');
        coderCard.state.textContent = e.changed.length ? `changed ${e.changed.length} file${e.changed.length > 1 ? 's' : ''}` : 'finished with no edits';
        coderCard = null;
      }
      break;
    }
    case 'changes': setChanges(e.files); break;
    case 'approval': {
      const card = el('div', 'approval');
      const actions = el('div', 'actions');
      const deny = el('button', 'ghost', 'Deny');
      const isCommand = !e.kind || e.kind === 'command';
      const run = el('button', 'primary', isCommand ? 'Run' : 'Allow');
      const always = el('button', 'ghost', isCommand ? 'Always run' : 'Always allow');
      always.title = isCommand ? 'Run it now, and do not ask again for this exact command in this project' : 'Allow it now, and do not ask again for this exact request in this project';
      const settle = (ok, remember = false) => {
        api.approve(e.id, ok, remember);
        if (ok) card.remove();
        else { actions.textContent = ''; actions.append(el('span', 'muted', 'Denied')); }
      };
      deny.onclick = () => settle(false);
      run.onclick = () => settle(true);
      always.onclick = () => settle(true, true);
      actions.append(deny, always, run);
      const asks = isCommand ? 'The assistant wants to run a command:'
        : e.kind === 'edit' ? 'The assistant wants to change a file:'
          : e.kind === 'read' ? 'The assistant wants to read a file:'
            : 'The assistant is asking to:';
      card.append(el('div', null, asks), el('div', 'cmd', e.command), actions);
      append(card);
      scrollDown();
      break;
    }
    case 'notice': notice(e.text); break;
    case 'error': finishRun(); notice(e.message, 'error'); break;
    case 'stopped': finishRun(); notice('Stopped.'); break;
    case 'done':
      finishRun();
      if (replaying || typeof editSummary !== 'function') finishedLine(e.ms);
      else editSummary().catch(() => {}).then(() => finishedLine(e.ms));
      break;
    default: break;
  }
}

function finishRun() {
  endStream();
  if (coderCard) { coderCard.root.classList.remove('running'); coderCard.state.textContent = 'stopped'; coderCard = null; }
  for (const row of toolRows.values()) row.classList.remove('running');
  toolRows.clear();
  const halfWritten = [...new Set([...live.values()].map((s) => s.path).filter(Boolean))];
  live.clear();
  liveDecor?.clear();
  for (const p of halfWritten) liveSettle(p);
  setBusy(false);
  if (!replaying) refreshTree();
}

async function sendMessage() {
  const input = $('input');
  const text = input.value.trim();
  if (!text || busy) return;
  if (!hasFolder) return notice('Open a folder first so the assistant has a project to work in.');
  if (!(await cloudGate())) return;
  await Promise.all([...agentEdits.values()]).catch(() => {}); // let any edit still being shown finish first
  try { await saveAll(); } catch (e) { return notice(`Could not save open files: ${cleanError(e)}`, 'error'); }
  let selection = '';
  if (!review && activePath && editor.getModel()) {
    const sel = editor.getSelection();
    if (sel && !sel.isEmpty()) selection = editor.getModel().getValueInRange(sel);
  }
  input.value = '';
  autoGrow();
  const bubble = append(userBubble(text));
  scrollDown();
  setBusy(true);
  try {
    const started = await api.agentSend({ text, activeFile: activePath, selection, think: $('think').checked, direct: !$('use-orch').checked, review: $('use-review').checked, mode: effectiveMode() });
    if (!started) {
      setBusy(false);
      bubble.remove();
      if (!$('input').value) { $('input').value = text; autoGrow(); }
      notice('The assistant is still finishing something (for example, compacting the chat). Send again in a moment.');
    } else addRestore(bubble, started);
  } catch (e) {
    setBusy(false);
    notice(cleanError(e), 'error');
  }
}

function autoGrow() {
  const i = $('input');
  i.style.height = 'auto';
  i.style.height = `${Math.min(i.scrollHeight, 180)}px`;
}

// ---------- pending changes and review ----------

function setChanges(files) {
  pendingChanges = files;
  $('changes').hidden = files.length === 0;
  $('changes-count').textContent = `${files.length} file${files.length === 1 ? '' : 's'} changed`;
  const list = $('changes-list');
  list.textContent = '';
  for (const f of files) {
    const row = el('div', `change${review?.path === f.path ? ' active' : ''}`);
    row.title = `See what changed in ${f.path}`;
    const path = el('span', 'path'); path.append(el('bdi', null, f.path));
    const reject = el('button', 'ghost', 'Undo');
    const accept = el('button', 'ghost', 'Keep');
    reject.title = f.isNew ? 'Delete this new file' : 'Put the file back the way it was';
    accept.title = 'Keep the change and remove it from this list';
    reject.onclick = (ev) => { ev.stopPropagation(); undoChange(f.path); };
    accept.onclick = (ev) => { ev.stopPropagation(); keepChange(f.path); };
    row.append(el('span', `tag${f.isNew ? '' : ' mod'}`, f.isNew ? 'new' : 'edit'), path, el('span', 'spacer'), reject, accept);
    row.onclick = () => openReview(f.path);
    list.append(row);
  }
  if (review && !review.git && !files.some((f) => f.path === review.path)) closeReview(true);
}

async function openReview(path) {
  const c = await api.changeGet(path);
  if (!c) return;
  if (review) closeReview(false);
  const cur = tabs.get(activePath);
  if (cur && editor.getModel() === cur.model) cur.viewState = editor.saveViewState();
  const stamp = Date.now();
  const original = monaco.editor.createModel(c.original ?? '', undefined, monaco.Uri.parse(`review-a-${stamp}:///${encodeURI(path)}`));
  const modified = monaco.editor.createModel(c.proposed, undefined, monaco.Uri.parse(`review-b-${stamp}:///${encodeURI(path)}`));
  diffEditor.setModel({ original, modified });
  review = { path, original, modified };
  review.isNew = c.original === null;
  $('review-title').textContent = `${c.original === null ? 'New file' : 'Changes'} · ${path}`;
  $('review-reject').hidden = false;
  $('review-accept').hidden = false;
  showCenter('diff');
  renderTabs();
  setChanges(pendingChanges);
}

// ----- one Keep / Undo beside each separate change in the file being reviewed -----
let hunkWidgets = [];
function clearHunks() {
  const ed = diffEditor.getModifiedEditor();
  for (const w of hunkWidgets) ed.removeContentWidget(w);
  hunkWidgets = [];
}
function drawHunks() {
  clearHunks();
  if (!review) return;
  const changes = diffEditor.getLineChanges() || [];
  // Comparing with the last commit is for reading only: no Keep / Undo beside each change.
  if (review.git) { $('review-title').textContent = `${changes.length} change${changes.length === 1 ? '' : 's'} since the last commit · ${review.path}`; return; }
  const ed = diffEditor.getModifiedEditor();
  const model = ed.getModel();
  if (!model) return;
  $('review-title').textContent = `${changes.length} change${changes.length === 1 ? '' : 's'} · ${review.path}${review.isNew ? ' (new file)' : ''}`;
  const stamp = Date.now();
  changes.forEach((ch, i) => {
    const line = Math.min(model.getLineCount(), Math.max(1, ch.modifiedStartLineNumber));
    const node = el('div', 'hunk-actions');
    const undo = el('button', null, 'Undo');
    const keep = el('button', 'keep', 'Keep');
    undo.title = 'Put this part back to how it was';
    keep.title = 'Keep this part';
    const act = (isKeep) => (e) => { e.preventDefault(); e.stopPropagation(); applyHunk(ch, isKeep, changes.length).catch((err) => notice(cleanError(err), 'error')); };
    undo.onmousedown = act(false);
    keep.onmousedown = act(true);
    node.append(undo, keep);
    const w = {
      getId: () => `hunk-${stamp}-${i}`,
      getDomNode: () => node,
      getPosition: () => ({ position: { lineNumber: line, column: model.getLineMaxColumn(line) }, preference: [monaco.editor.ContentWidgetPositionPreference.EXACT] }),
    };
    ed.addContentWidget(w);
    hunkWidgets.push(w);
  });
}

// Keep or undo one change. Keeping folds it into the remembered "before" text; undoing puts the old lines back in the file.
async function applyHunk(ch, keep, count) {
  const r = review;
  if (!r) return;
  // The only change to a brand-new file: undoing it removes the file, as Undo all does.
  if (!keep && r.isNew && count === 1) return undoChange(r.path);
  const O = r.original.getLinesContent();
  const M = r.modified.getLinesContent();
  const oldLines = ch.originalEndLineNumber ? O.slice(ch.originalStartLineNumber - 1, ch.originalEndLineNumber) : [];
  const newLines = ch.modifiedEndLineNumber ? M.slice(ch.modifiedStartLineNumber - 1, ch.modifiedEndLineNumber) : [];
  if (keep) {
    const at = ch.originalEndLineNumber ? ch.originalStartLineNumber - 1 : ch.originalStartLineNumber; // an insertion goes after that line
    O.splice(at, oldLines.length, ...newLines);
    await api.changeSetOriginal(r.path, O.join(r.original.getValueLength() ? r.original.getEOL() : r.modified.getEOL()));
  } else {
    const at = ch.modifiedEndLineNumber ? ch.modifiedStartLineNumber - 1 : ch.modifiedStartLineNumber;
    M.splice(at, newLines.length, ...oldLines);
    const text = M.join(r.modified.getEOL());
    await api.writeFile(r.path, text);
    const t = tabs.get(r.path);
    if (t) { t.model.setValue(text); t.saved = t.model.getAlternativeVersionId(); renderTabs(); }
  }
  const c = await api.changeGet(r.path);
  if (!c || (c.original ?? '').replace(/\r\n/g, '\n') === c.proposed.replace(/\r\n/g, '\n')) {
    await api.changeKeep(r.path); // nothing left to decide in this file
    closeReview(true);
    setChanges(await api.changesList());
    return;
  }
  await openReview(r.path);
}

function closeReview(restore) {
  if (!review) return;
  clearHunks();
  diffEditor.setModel(null);
  review.original.dispose();
  review.modified.dispose();
  review = null;
  if (restore) {
    if (activePath && tabs.has(activePath)) { showCenter('editor'); editor.focus(); } else showCenter('welcome');
    renderTabs();
    setChanges(pendingChanges);
  }
}

async function keepChange(path) { await api.changeKeep(path || null); }
async function undoChange(path, force = false) {
  try {
    const undone = await api.changeUndo(path || null, force);
    const clash = undone.filter((u) => u.conflict);
    if (clash.length && !force) {
      const names = clash.map((u) => u.path).slice(0, 6).join(', ');
      const ok = await uiConfirm({
        title: clash.length === 1 ? 'This file has changed since the assistant edited it' : 'These files have changed since the assistant edited them',
        body: [names, 'Undoing puts back the version from before the assistant\'s first edit, so the later changes are lost too.'],
        ok: 'Undo anyway', cancel: 'Keep as it is', danger: true,
      });
      if (ok) for (const u of clash) await undoChange(u.path, true);
    }
    const done = undone.filter((u) => !u.conflict);
    for (const u of done) if (u.deleted) closeTab(u.path, true);
    await reloadTabs(done.filter((u) => !u.deleted).map((u) => u.path));
    await refreshTree();
  } catch (e) { notice(`Could not undo: ${cleanError(e)}`, 'error'); }
}

// ---------- status, layout, keys ----------

async function pollHealth() {
  try {
    const h = await api.health();
    for (const k of ['orchestrator', 'coder']) {
      const d = $(`dot-${k}`);
      d.className = `dot ${h[k] ? 'up' : 'down'}`;
      d.parentElement.title = h[k] ? `${k} model is running` : `${k} model is not reachable. Start its llama-server window.`;
    }
    acUp = !!h.autocomplete;
    renderAcToggle();
  } catch { /* ignore */ }
}

function initResizers() {
  for (const r of document.querySelectorAll('.resizer')) {
    r.addEventListener('mousedown', (down) => {
      down.preventDefault();
      const left = r.dataset.side === 'left';
      const pane = left ? $('sidebar') : $('chat');
      const startX = down.clientX;
      const startW = pane.getBoundingClientRect().width;
      r.classList.add('dragging');
      const move = (m) => {
        const dx = m.clientX - startX;
        const w = Math.max(left ? 160 : 300, Math.min(left ? 520 : 760, startW + (left ? dx : -dx)));
        pane.style.width = `${w}px`;
      };
      const up = () => { r.classList.remove('dragging'); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
  }
}

function initKeys() {
  window.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    const run = (fn) => { e.preventDefault(); e.stopPropagation(); fn(); };
    if (k === '`') return run(() => toggleTerminal());
    // Inside the terminal, every other Ctrl shortcut belongs to the shell.
    if (e.target instanceof Element && e.target.closest('#terminal')) return;
    if (k === 's') run(() => saveTab(focusedTab()).catch((err) => notice(`Could not save: ${cleanError(err)}`, 'error')));
    else if (k === 'o') run(openFolder);
    else if (k === 'w' && e.shiftKey) run(() => closeProject().catch((err) => notice(cleanError(err), 'error')));
    else if (k === 'l') run(() => $('input').focus());
    else if (k === 'b') run(() => document.body.classList.toggle('no-sidebar'));
    else if (k === 'w') run(() => { if (review) closeReview(true); else if (activePath) closeTab(activePath); });
  }, true);
}

async function start() {
  document.body.classList.add(`platform-${api.platform}`);
  initEditor();
  showCenter('welcome');
  initResizers();
  initKeys();

  $('open-folder').onclick = openFolder;
  $('close-project').onclick = () => closeProject().catch((e) => notice(cleanError(e), 'error'));
  const reveal = () => api.revealFolder().catch((err) => notice(cleanError(err), 'error'));
  $('reveal-folder').onclick = reveal;
  $('project-name').onclick = reveal;
  // One handler for every Copy button in the chat, including ones still being streamed.
  $('messages').addEventListener('click', async (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest('button.copy') : null;
    if (!btn) return;
    const code = btn.parentElement.querySelector('code');
    if (!code) return;
    try { await api.copyText(code.textContent); btn.textContent = 'Copied'; } catch { btn.textContent = 'Failed'; }
    setTimeout(() => { if (btn.isConnected) btn.textContent = 'Copy'; }, 1300);
  });
  $('welcome-open').onclick = openFolder;
  $('send').onclick = sendMessage;
  window.addEventListener('keydown', () => { lastUserKey = Date.now(); }, true);
  window.addEventListener('focus', () => { refreshCleanTabs(); });
  messagesEl().addEventListener('click', async (e) => {
    const a = e.target instanceof Element ? e.target.closest('a.flink') : null;
    if (!a) return;
    e.preventDefault();
    const m = /^(.*?)(?::(\d+))?(?::\d+)?$/.exec(a.dataset.path || '');
    let p = (m && m[1] || '').replace(/\\/g, '/');
    const line = m && m[2] ? Number(m[2]) : 0;
    try {
      const rootDir = String((await api.getState()).root || '').replace(/\\/g, '/');
      if (rootDir && p.toLowerCase().startsWith(`${rootDir.toLowerCase()}/`)) p = p.slice(rootDir.length + 1);
      if (/^([a-z]:)?\//i.test(p)) return notice('That file is outside this project.');
      await openFile(normPath(p));
      if (line && activePath === normPath(p)) { editor.revealLineInCenter(line); editor.setPosition({ lineNumber: line, column: 1 }); }
    } catch (err) { notice(cleanError(err), 'error'); }
  });
  // Files changed outside TGTHR while it is open.
  let fsBusy = false;
  let fsAgain = null;
  const onFsChanged = async (info) => {
    if (fsBusy) { fsAgain = { gitOnly: !!(fsAgain ? fsAgain.gitOnly && info.gitOnly : info.gitOnly) }; return; }
    fsBusy = true;
    try {
      if (info.gitOnly) { if (typeof refreshGit === 'function') await refreshGit(); }
      else { if (typeof filesChanged === 'function') filesChanged(); await refreshTree(); await refreshCleanTabs(); }
    } catch { /* the next change tries again */ }
    fsBusy = false;
    if (fsAgain) { const next = fsAgain; fsAgain = null; onFsChanged(next); }
  };
  api.onFsChanged(onFsChanged);
  // Monaco cancels its own background work when a file or comparison is closed; that is not an error.
  window.addEventListener('unhandledrejection', (e) => { if (e.reason && (e.reason.name === 'Canceled' || e.reason.message === 'Canceled')) e.preventDefault(); });
  // The window is about to close: save what auto-save would have saved, and ask about the rest.
  api.onClosing(async () => {
    try {
      await Promise.all([...agentEdits.values()]).catch(() => {});
      const dirty = () => [...tabs.values()].filter((t) => isDirty(t) && !t.isNew && !agentIsWriting(t.path));
      if (dirty().length && $('autosave-toggle').classList.contains('on')) { for (const t of dirty()) { try { await saveTab(t); } catch { /* asked about below */ } } }
      const left = dirty();
      if (left.length) {
        const ok = await uiConfirm({ title: 'Close without saving?', body: [left.map((t) => t.path).slice(0, 6).join(', '), 'These files have changes that have not been saved.'], ok: 'Close anyway', cancel: 'Keep TGTHR open', danger: true });
        if (!ok) return api.closeAnswer(false);
      }
      api.closeAnswer(true);
    } catch { api.closeAnswer(true); }
  });
  $('activity-toggle').onclick = () => window.__ui.toggleThoughts();
  $('plan-toggle').onclick = () => window.__ui.togglePlan();
  $('stop').onclick = () => api.agentStop();
  $('new-chat').onclick = async () => {
    try { await api.agentReset(); } catch (e) { return notice(cleanError(e), 'error'); }
    await reloadChat();
  };
  $('accept-all').onclick = () => keepChange(null);
  $('reject-all').onclick = () => undoChange(null);
  $('review-accept').onclick = () => review && keepChange(review.path);
  $('review-reject').onclick = () => review && undoChange(review.path);
  $('review-close').onclick = () => closeReview(true);
  $('term-toggle').onclick = () => toggleTerminal();
  $('term-hide').onclick = () => toggleTerminal(false);
  $('term-restart').onclick = () => restartTerminal();
  initTermResizer();
  initFeatures();
  await initUi2();
  await initCloud();
  if (typeof initFamiliar === 'function') initFamiliar();
  if (typeof initMenus === 'function') initMenus();

  const input = $('input');
  input.addEventListener('input', autoGrow);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); }
  });

  $('think').addEventListener('change', saveUi);
  $('use-orch').addEventListener('change', () => { syncModeUi(); saveUi(); });
  $('use-review').addEventListener('change', saveUi);
  $('setup-download').onclick = () => api.serversDownload();
  $('setup-cancel').onclick = () => api.serversCancel();
  $('setup-retry').onclick = () => api.serversRetry();
  api.onServersStatus(renderSetup);
  renderSetup(await api.serversGet());

  api.onAgentEvent(handleEvent);
  await applyState(await api.getState());
  setChanges(await api.changesList());
  await restoreSession();
  refreshContext();
  pollHealth();
  setInterval(pollHealth, 4000);
}

// Hooks used by the developer self-test.
window.__ui = { openFile, openReview, handleEvent, toggleTerminal, getEditor: () => editor, getTerm: () => term, sendText: (t) => { $('input').value = t; return sendMessage(); } };

// Absolute URL: the editor's background workers cannot resolve a relative path.
require.config({ paths: { vs: new URL('../node_modules/monaco-editor/min/vs', window.location.href).href } });
require(['vs/editor/editor.main'], () => { start().catch((e) => console.error('startup failed', e)); });
