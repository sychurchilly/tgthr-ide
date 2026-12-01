'use strict';
/* global cleanModelName, uiConfirm, iconSvg, fileKind, renderAccounts, renderLocalSettings, renderCloudSettings, showWizard, monaco, $, api, el, editor, term, aterm, tabs, activePath, review, hasFolder, pendingChanges, notice, cleanError,
   openFile, closeTab, saveTab, isDirty, activate, refreshTree, renderTabs, showMenu, projectFiles, filesChanged,
   keepChange, undoChange, fitTerminal, atermFit, updateSaveUi, toggleHistory, saveUi, syncModeUi, openFolder, showCenter */

// Second layer of interface features: settings, themes, the model panel, clickable file names,
// the all-changes review, file icons and git colours, the split editor, and recent projects.

// ---------- settings (theme, font size, model size, temperature limits) ----------

let appInfo = null; // { settings, hardware, tier, tiers, version, platform }
const cfg = () => (appInfo ? appInfo.settings : { theme: 'dark', fontSize: 13, tier: 'auto', warmAt: 85, hotAt: 95 });
const tempWarm = () => cfg().warmAt;
const tempHot = () => cfg().hotAt;

const TERM_THEMES = {
  dark: {
    background: '#0d0e10', foreground: '#e4e6eb', cursor: '#8ab4ff', cursorAccent: '#0d0e10', selectionBackground: '#2b3a55',
    black: '#191b1f', red: '#ff8080', green: '#5fd39a', yellow: '#f0c674', blue: '#8ab4ff', magenta: '#c9a0ff', cyan: '#6fd6e0', white: '#c3c7cf',
    brightBlack: '#5d636e', brightRed: '#ffa0a0', brightGreen: '#8ae6b8', brightYellow: '#f7d98f', brightBlue: '#a9c8ff', brightMagenta: '#dbbdff', brightCyan: '#9be6ee', brightWhite: '#ffffff',
  },
  light: {
    background: '#ffffff', foreground: '#1c1f24', cursor: '#2f6fed', cursorAccent: '#ffffff', selectionBackground: '#cfe0ff',
    black: '#1c1f24', red: '#c62828', green: '#1a7f4b', yellow: '#946200', blue: '#2259c7', magenta: '#7b3fb5', cyan: '#0f7c8a', white: '#6b7280',
    brightBlack: '#8b919c', brightRed: '#d33d3d', brightGreen: '#1a8f55', brightYellow: '#a86a00', brightBlue: '#2f6fed', brightMagenta: '#8e4fd0', brightCyan: '#128a99', brightWhite: '#1c1f24',
  },
};

function defineLightTheme() {
  monaco.editor.defineTheme('spark-light', {
    base: 'vs',
    inherit: true,
    rules: [{ token: 'comment', foreground: '8b919c', fontStyle: 'italic' }],
    colors: {
      'editor.background': '#ffffff',
      'editor.foreground': '#1c1f24',
      'editorLineNumber.foreground': '#b8bdc6',
      'editorLineNumber.activeForeground': '#5f6672',
      'editor.lineHighlightBackground': '#f4f6f9',
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': '#cfe0ff',
      'editorCursor.foreground': '#2f6fed',
      'editorIndentGuide.background1': '#eceff3',
      'editorWidget.background': '#f6f7f9',
      'editorWidget.border': '#d9dde3',
      'diffEditor.insertedTextBackground': '#1a8f5526',
      'diffEditor.removedTextBackground': '#d33d3d22',
      'diffEditor.insertedLineBackground': '#1a8f5514',
      'diffEditor.removedLineBackground': '#d33d3d12',
    },
  });
}

// Terminals are created lazily, so this is also called right after one is made.
function applyTerminalLook() {
  const theme = TERM_THEMES[cfg().theme] || TERM_THEMES.dark;
  for (const t of [typeof term !== 'undefined' ? term : null, typeof aterm !== 'undefined' ? aterm : null]) {
    if (!t) continue;
    t.options.theme = theme;
    t.options.fontSize = cfg().fontSize;
  }
  try { fitTerminal(); atermFit?.fit(); } catch { /* not visible */ }
}

function applyLook() {
  const s = cfg();
  document.body.classList.toggle('theme-light', s.theme === 'light');
  monaco.editor.setTheme(s.theme === 'light' ? 'spark-light' : 'spark');
  const opts = { fontSize: s.fontSize, lineHeight: Math.round(s.fontSize * 1.62) };
  editor.updateOptions(opts);
  editor2?.updateOptions(opts);
  applyTerminalLook();
}

async function setSetting(patch) {
  try {
    appInfo = await api.settingsSet(patch);
    applyLook();
  } catch (e) { notice(cleanError(e), 'error'); }
}

function field(label, hint, control) {
  const row = el('div', 'srow');
  const text = el('div', 'stext');
  text.append(el('div', 'slabel', label));
  if (hint) text.append(el('div', 'shint', hint));
  row.append(text, control);
  return row;
}
function selectOf(options, value, onChange) {
  const s = el('select');
  for (const [v, label] of options) { const o = el('option', null, label); o.value = v; s.append(o); }
  s.value = value;
  s.onchange = () => onChange(s.value);
  return s;
}
function numberOf(value, min, max, onChange) {
  const i = el('input');
  i.type = 'number'; i.min = min; i.max = max; i.value = value;
  i.onchange = () => { const n = Math.max(min, Math.min(max, Number(i.value) || value)); i.value = n; onChange(n); };
  return i;
}
// A settings checkbox that mirrors one of the existing switches elsewhere in the window.
function mirrorOf(getState, toggle) {
  const c = el('input');
  c.type = 'checkbox';
  c.checked = getState();
  c.onchange = () => { if (c.checked !== getState()) toggle(); c.checked = getState(); };
  return c;
}

// ---------- Settings > Updates: check GitHub, download the installer, install it ----------

let updateBox = null;
let updateWatched = false;
const mb = (bytes) => `${Math.round((bytes || 0) / 1e6)} MB`;

function drawUpdates(u) {
  if (!updateBox || !updateBox.isConnected || !u) return;
  updateBox.textContent = '';
  const run = (fn) => async () => { try { drawUpdates(await fn()); } catch (e) { notice(cleanError(e), 'error'); } };
  const btn = (label, cls, fn) => { const b = el('button', cls, label); b.onclick = run(fn); return b; };
  const card = el('div', `ucard ${u.state}`);
  const title = el('div', 'utitle');
  const line = el('div', 'uline');
  const actions = el('div', 'uactions');
  card.append(title, line);

  if (u.state === 'checking') {
    title.textContent = 'Checking for a new version…';
  } else if (u.state === 'available') {
    title.textContent = `TGTHR ${u.latest} is available`;
    line.textContent = u.asset
      ? `You have ${u.current}. The download is ${mb(u.asset.bytes)}. TGTHR closes, installs the new version and opens again; your chats and settings are kept.`
      : `You have ${u.current}. This release has no installer for this kind of computer, so get it from the release page.`;
    if (u.asset) actions.append(btn('Download and install', 'primary', api.updateDownload));
  } else if (u.state === 'downloading') {
    const pct = u.asset && u.asset.bytes ? Math.min(100, ((u.received || 0) / u.asset.bytes) * 100) : 0;
    title.textContent = `Downloading TGTHR ${u.latest}`;
    line.textContent = `${Math.floor(pct)}% of ${mb(u.asset.bytes)}`;
    const bar = el('div', 'wpbar');
    const fill = el('i');
    fill.style.width = `${pct}%`;
    bar.append(fill);
    card.append(bar);
    actions.append(btn('Cancel', 'ghost', api.updateCancel));
  } else if (u.state === 'ready') {
    title.textContent = `TGTHR ${u.latest} is ready to install`;
    line.textContent = u.message || 'The download was checked against the published file. TGTHR will close, install, and open again.';
    actions.append(btn('Install and restart', 'primary', api.updateInstall));
  } else if (u.state === 'installing') {
    title.textContent = 'Starting the installer…';
    line.textContent = 'TGTHR is about to close.';
  } else if (u.state === 'error') {
    title.textContent = 'The update did not go through';
    line.textContent = u.message || 'Something went wrong.';
    actions.append(btn('Try again', 'primary', u.newer && u.asset ? api.updateDownload : api.updateCheck));
  } else if (u.state === 'current') {
    title.textContent = 'TGTHR is up to date';
    line.textContent = `You have ${u.current}, the newest version.${u.checkedAt ? ` Checked ${new Date(u.checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.` : ''}`;
  } else {
    title.textContent = `TGTHR ${u.current || ''}`.trim();
    line.textContent = cfg().checkUpdates === false ? 'Automatic checks are off. Use Check now to look for a new version.' : 'TGTHR looks for new versions when it starts and a few times a day.';
  }
  if (u.state !== 'checking' && u.state !== 'downloading' && u.state !== 'installing') actions.append(btn('Check now', 'ghost', api.updateCheck));
  if (u.url && (u.state === 'available' || u.state === 'error' || u.state === 'ready')) {
    const b = el('button', 'ghost', 'Open the release page');
    b.onclick = () => api.openExternal(u.url).catch((e) => notice(cleanError(e), 'error'));
    actions.append(b);
  }
  card.append(actions);
  updateBox.append(card);
  updateBox.append(el('div', 'shint sintro', 'Updates come from the project\'s releases on GitHub. Nothing about you or your code is sent: TGTHR only asks GitHub for the latest version number and downloads the installer.'));
}

function renderUpdates(body) {
  updateBox = el('div', 'ubox');
  body.append(updateBox);
  if (appInfo && appInfo.store) {
    updateBox.append(el('div', 'shint sintro', `This copy of TGTHR (${appInfo.version}) was installed from the Microsoft Store, which keeps it up to date. There is nothing to do here.`));
    return;
  }
  const auto = el('input');
  auto.type = 'checkbox';
  auto.checked = cfg().checkUpdates !== false;
  auto.onchange = async () => { try { appInfo = await api.settingsSet({ checkUpdates: auto.checked }); } catch (e) { notice(cleanError(e), 'error'); } auto.checked = cfg().checkUpdates !== false; api.updateGet().then(drawUpdates).catch(() => {}); };
  body.append(field('Check for updates automatically', 'When on, TGTHR asks GitHub for the latest version number when it starts and a few times a day. Nothing else is sent.', auto));
  if (cfg().checkUpdates === false) { if (!updateWatched) { updateWatched = true; api.onUpdateStatus(drawUpdates); } api.updateGet().then(drawUpdates).catch(() => {}); return; }
  if (!updateWatched) { updateWatched = true; api.onUpdateStatus(drawUpdates); }
  api.updateGet().then((u) => { drawUpdates(u); if (u.state === 'idle') api.updateCheck().then(drawUpdates).catch(() => {}); }).catch(() => {});
}

// Settings: a list of pages on the left, one page of options on the right.
const SETTINGS_PAGES = [
  ['general', 'General', 'Look, editor and project folder'],
  ['assistant', 'Assistant', 'How your messages are handled'],
  ['local', 'Local models', 'Models that run on this computer'],
  ['accounts', 'Accounts', 'Sign in to the coding agents you use'],
  ['cloud', 'Cloud providers', 'API keys'],
  ['updates', 'Updates', 'Get the newest version of TGTHR'],
  ['advanced', 'Advanced', 'Temperature, logs and setup'],
];
let settingsPage = 'general';

async function openSettings(page) {
  if (typeof page === 'string' && SETTINGS_PAGES.some((p) => p[0] === page)) settingsPage = page;
  try { appInfo = await api.settingsGet(); cloudInfo = appInfo; } catch { /* use what we have */ }
  const s = cfg();
  const box = $('settings-box');
  box.textContent = '';

  const nav = el('nav', 'snav');
  nav.append(el('div', 'snav-title', 'Settings'));
  for (const [id, label] of SETTINGS_PAGES) {
    const b = el('button', `snav-item${id === settingsPage ? ' on' : ''}`, label);
    b.onclick = () => openSettings(id);
    nav.append(b);
  }
  nav.append(el('span', 'spacer'), el('div', 'snav-version', appInfo ? `TGTHR ${appInfo.version}` : ''));

  const pane = el('div', 'spane');
  const current = SETTINGS_PAGES.find((p) => p[0] === settingsPage);
  const head = el('div', 'shead');
  const titles = el('div');
  titles.append(el('div', 'stitle', current[1]), el('div', 'ssub', current[2]));
  const close = el('button', 'ghost', 'Close');
  close.onclick = closeSettings;
  head.append(titles, close);
  const body = el("div", "spage");
  pane.append(head, body);
  box.append(nav, pane);

  const section = (title) => body.append(el('div', 'ssection', title));
  const mirrorBox = (id) => mirrorOf(() => $(id).checked, () => { $(id).checked = !$(id).checked; $(id).dispatchEvent(new Event('change')); });

  if (settingsPage === 'general') {
    section('Appearance');
    body.append(field('Theme', null, selectOf([['dark', 'Dark'], ['light', 'Light']], s.theme, (v) => setSetting({ theme: v }))));
    body.append(field('Text size', 'Editor and terminal.', numberOf(s.fontSize, 10, 24, (n) => setSetting({ fontSize: n }))));
    section('Editor');
    body.append(field('Auto-save', 'Saves a moment after you stop typing, and when you switch to another app.',
      mirrorOf(() => $('autosave-toggle').classList.contains('on'), () => $('autosave-toggle').click())));
    body.append(field('Autocomplete', 'Grey suggestions as you type; Tab accepts.',
      mirrorOf(() => !/off/i.test($('ac-label').textContent), () => $('ac-toggle').click())));
    section('Project folder');
    const st = await api.getState();
    const change = el('button', 'ghost', 'Open another folder');
    change.onclick = async () => { closeSettings(); openFolder(); };
    body.append(field('Working in', st.root || 'No folder open', change));
    if (appInfo && appInfo.defaultFolder) {
      const isDefault = st.root === appInfo.defaultFolder;
      const go = el('button', 'ghost', isDefault ? 'In use' : 'Use it');
      go.disabled = isDefault;
      go.onclick = () => { closeSettings(); openFolder(appInfo.defaultFolder); };
      body.append(field('TGTHR\'s own folder', `${appInfo.defaultFolder}. TGTHR works here until you open a folder of your own.`, go));
    }
  } else if (settingsPage === 'assistant') {
    section('For this project');
    body.append(field('Classifier', 'Rewrites your message into a clearer prompt before the coder sees it. Local models only.', mirrorBox('use-orch')));
    body.append(field('Review prompts', 'Show each improved prompt for editing before it is sent.', mirrorBox('use-review')));
    body.append(field('Think', 'Let the classifier reason first. Slower.', mirrorBox('think')));
    let chk = null;
    try { chk = await api.checkGet(); } catch { /* no project */ }
    if (chk) {
      section('Checks');
      const on = el('input');
      on.type = 'checkbox'; on.checked = !!chk.enabled;
      on.onchange = async () => { chk = await api.checkSet({ enabled: on.checked, confirmed: true }); };
      body.append(field('Run checks after changes', 'After the assistant changes files, run the command below and show whether it passed.', on));
      const cmd = el('input');
      cmd.type = 'text'; cmd.spellcheck = false; cmd.className = 'swide';
      cmd.value = chk.command || '';
      cmd.placeholder = chk.detected || 'for example: npm test';
      cmd.onchange = async () => { chk = await api.checkSet({ command: cmd.value }); cmd.value = chk.command || ''; };
      body.append(field('Command', chk.detected ? `Found in this project: ${chk.detected}` : 'TGTHR did not find a test command in this project. Type one to use.', cmd));
    }
  } else if (settingsPage === 'local') {
    renderLocalSettings(body);
  } else if (settingsPage === 'accounts') {
    renderAccounts(body);
  } else if (settingsPage === 'cloud') {
    renderCloudSettings(body);
  } else if (settingsPage === 'updates') {
    renderUpdates(body);
  } else {
    section('Temperature warning');
    body.append(field('Amber at', 'Degrees Celsius.', numberOf(s.warmAt, 40, 110, (n) => setSetting({ warmAt: n }))));
    body.append(field('Red at', 'Degrees Celsius.', numberOf(s.hotAt, 41, 120, (n) => setSetting({ hotAt: n }))));
    section('Data');
    const logBtn = el('button', 'ghost', 'Show file');
    logBtn.onclick = async () => { const p = await api.trainingReveal(); if (!p) notice('No prompts have been logged yet.'); };
    body.append(field('Prompt log', 'Every improved prompt is saved on this computer for testing or fine-tuning the classifier.', logBtn));
    section('Setup');
    const again = el('button', 'ghost', 'Run setup again');
    again.onclick = () => { closeSettings(); showWizard(); };
    body.append(field('First-run setup', 'Check this computer again and choose how to run models.', again));
  }

  $('settings').hidden = false;
}
function closeSettings() { $('settings').hidden = true; }

// ---------- model panel (click the model dots) ----------

const STATE_TEXT = { ready: 'Running', starting: 'Loading…', checking: 'Checking…', missing: 'Not downloaded', downloading: 'Downloading…', stopped: 'Unloaded', error: 'Problem' };

async function renderModelPanel() {
  const pop = $('models-pop');
  let snap;
  try { snap = await api.serversGet(); } catch { return; }
  pop.textContent = '';
  pop.append(el('div', 'mhead', 'Models running on this computer'));
  for (const [key, m] of Object.entries(snap.models)) {
    const row = el('div', 'mrow');
    const text = el('div', 'mtext');
    const dot = el('i', `dot ${m.state === 'ready' ? 'up' : m.state === 'error' ? 'down' : ''}`);
    const title = el('div', 'mtitle');
    title.append(dot, el('span', null, m.label), el('span', 'mstate', STATE_TEXT[m.state] || m.state));
    text.append(title, el('div', 'msub', `${m.displayName || cleanModelName(m.file)} · ${(m.bytes / 1e9).toFixed(1)} GB`));
    if (m.message) text.append(el('div', 'msub bad', m.message));
    const actions = el('div', 'mactions');
    const btn = (label, tip, fn) => { const b = el('button', 'ghost', label); b.title = tip; b.onclick = async () => { b.disabled = true; try { await fn(); } catch (e) { notice(cleanError(e), 'error'); } }; actions.append(b); };
    if (m.state === 'ready' || m.state === 'starting') {
      btn('Unload', 'Free its memory. The model stays downloaded.', () => api.serverStop(key));
      btn('Restart', 'Stop it and load it again.', () => api.serverRestart(key));
    } else if (m.state === 'stopped' || m.state === 'error') {
      btn('Load', 'Load it into memory.', () => api.serverStart(key));
    }
    row.append(text, actions);
    pop.append(row);
  }
  if (!Object.keys(snap.models).some((k) => k === 'orchestrator')) {
    pop.append(el('div', 'msub mnote', Object.keys(snap.models).length ? 'Only local autocomplete runs on this computer. The assistant uses your AI account or an API key; see Settings.' : 'No models run on this computer. The assistant uses your AI account or an API key; see Settings.'));
  }
}
async function toggleModelPanel(show) {
  const pop = $('models-pop');
  const want = show ?? pop.hidden;
  pop.hidden = !want;
  if (want) await renderModelPanel();
}

// ---------- clickable file names in the chat ----------

async function openFromChat(text) {
  const p = String(text || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p || !hasFolder) return false;
  const files = await projectFiles();
  if (!files.includes(p)) return false;
  await openFile(p);
  return true;
}

// ---------- review all changes in one view ----------

// Line-by-line difference between two texts, as a list of { type: ' ' | '+' | '-', text, a, b }.
function lineDiff(before, after) {
  const A = before.split('\n');
  const B = after.split('\n');
  let start = 0;
  while (start < A.length && start < B.length && A[start] === B[start]) start++;
  let endA = A.length;
  let endB = B.length;
  while (endA > start && endB > start && A[endA - 1] === B[endB - 1]) { endA--; endB--; }
  const a = A.slice(start, endA);
  const b = B.slice(start, endB);
  if (a.length * b.length > 4000000) return null; // too large to compare here
  const w = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    }
  }
  const out = [];
  for (let k = 0; k < start; k++) out.push({ type: ' ', text: A[k], a: k + 1, b: k + 1 });
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { out.push({ type: ' ', text: a[i], a: start + i + 1, b: start + j + 1 }); i++; j++; }
    else if (j < b.length && (i === a.length || lcs[i * w + j + 1] >= lcs[(i + 1) * w + j])) { out.push({ type: '+', text: b[j], b: start + j + 1 }); j++; }
    else { out.push({ type: '-', text: a[i], a: start + i + 1 }); i++; }
  }
  for (let k = endA; k < A.length; k++) out.push({ type: ' ', text: A[k], a: k + 1, b: endB + (k - endA) + 1 });
  return out;
}

function renderDiffBody(container, original, current) {
  const rows = lineDiff((original || '').replace(/\r\n/g, '\n'), (current || '').replace(/\r\n/g, '\n'));
  if (!rows) { container.append(el('div', 'acnote', 'This file is too large to compare here. Click its name to open the side-by-side view.')); return { added: 0, removed: 0 }; }
  const keep = new Array(rows.length).fill(false);
  rows.forEach((r, idx) => { if (r.type !== ' ') for (let k = Math.max(0, idx - 3); k <= Math.min(rows.length - 1, idx + 3); k++) keep[k] = true; });
  let added = 0;
  let removed = 0;
  let gap = false;
  rows.forEach((r, idx) => {
    if (r.type === '+') added++;
    if (r.type === '-') removed++;
    if (!keep[idx]) { gap = true; return; }
    if (gap && container.childElementCount) container.append(el('div', 'acgap', '⋯'));
    gap = false;
    const line = el('div', `acline ${r.type === '+' ? 'add' : r.type === '-' ? 'del' : ''}`);
    line.append(el('span', 'acnum', r.type === '+' ? '' : String(r.a)), el('span', 'acnum', r.type === '-' ? '' : String(r.b)), el('span', 'acsign', r.type), el('span', 'actext', r.text));
    container.append(line);
  });
  if (!added && !removed) container.append(el('div', 'acnote', 'No differences: the file is back to how it was.'));
  return { added, removed };
}

async function showAllChanges() {
  const view = $('allchanges');
  const files = await api.changesList();
  view.textContent = '';
  const head = el('div', 'achead');
  const close = el('button', 'ghost', 'Close');
  close.onclick = closeAllChanges;
  const undoAll = el('button', 'ghost', 'Undo all');
  undoAll.onclick = async () => { await undoChange(null); closeAllChanges(); };
  const keepAll = el('button', 'primary', 'Keep all');
  keepAll.onclick = async () => { await keepChange(null); closeAllChanges(); };
  head.append(el('span', 'actitle', `${files.length} changed file${files.length === 1 ? '' : 's'}`), el('span', 'spacer'), undoAll, keepAll, close);
  view.append(head);
  const body = el('div', 'acbody');
  view.append(body);
  if (!files.length) body.append(el('div', 'acnote', 'There are no changes waiting for review.'));
  for (const f of files) {
    const c = await api.changeGet(f.path);
    if (!c) continue;
    const sec = el('div', 'acfile');
    const fh = el('div', 'acfhead');
    const name = el('button', 'ghost acname', f.path);
    name.title = 'Open this file';
    name.onclick = () => { closeAllChanges(); openFile(f.path); };
    const stat = el('span', 'acstat');
    const undo = el('button', 'ghost', 'Undo');
    undo.onclick = async () => { await undoChange(f.path); showAllChanges(); };
    const keep = el('button', 'ghost', 'Keep');
    keep.onclick = async () => { await keepChange(f.path); showAllChanges(); };
    fh.append(el('span', `tag${f.isNew ? '' : ' mod'}`, f.isNew ? 'new' : 'edit'), name, stat, el('span', 'spacer'), undo, keep);
    const lines = el('div', 'aclines');
    const { added, removed } = renderDiffBody(lines, c.original, c.proposed);
    stat.textContent = `+${added}  −${removed}`;
    sec.append(fh, lines);
    body.append(sec);
  }
  view.hidden = false;
}
function closeAllChanges() { $('allchanges').hidden = true; }

// ---------- file icons and git colours in the tree ----------

let gitMap = {};
const EXT_KIND = {
  js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'ts', tsx: 'ts', py: 'py', css: 'css', scss: 'css', html: 'html', htm: 'html',
  json: 'json', md: 'md', txt: 'md', yml: 'cfg', yaml: 'cfg', toml: 'cfg', env: 'cfg', png: 'img', jpg: 'img', jpeg: 'img', gif: 'img', svg: 'img', webp: 'img', ico: 'img',
  go: 'go', rs: 'rs', java: 'java', cs: 'java', php: 'php', rb: 'rb', sh: 'cfg', ps1: 'cfg', sql: 'json',
};

function markRow(row) {
  const p = row.dataset.path;
  if (!p) return;
  const isDir = row.classList.contains('dir');
  const g = isDir ? (Object.keys(gitMap).some((f) => f.startsWith(`${p}/`)) ? 'M' : '') : gitMap[p] || '';
  row.classList.toggle('git-m', g === 'M' || g === 'D');
  row.classList.toggle('git-a', g === 'A');
  const touched = pendingChanges.some((c) => (isDir ? c.path.startsWith(`${p}/`) : c.path === p));
  row.classList.toggle('agent-changed', touched);
  let badge = row.querySelector('.gbadge');
  const label = touched ? '●' : g ? (isDir ? '•' : g === 'A' ? 'U' : g) : '';
  if (label) {
    if (!badge) { badge = el('span', 'gbadge'); row.append(badge); }
    badge.textContent = label;
    badge.title = touched ? 'Changed by the assistant (see the changes list)' : g === 'A' ? 'New file, not yet in git' : g === 'D' ? 'Deleted in git' : 'Modified since the last commit';
  } else badge?.remove();
}

// Called for every row as the tree is drawn.
function decorateRow(row, entry) {
  // A small line icon for the kind of file; folders show closed or open.
  const icon = el('span', 'ficon');
  icon.innerHTML = entry.dir ? iconSvg('folder', 'fi-closed') + iconSvg('folderOpen', 'fi-open') : iconSvg(fileKind(entry.name));
  row.querySelector('.label').before(icon);
  markRow(row);
}
function remarkTree() { for (const row of document.querySelectorAll('#tree .row')) markRow(row); }
async function refreshGit() {
  let info = null;
  try { info = await api.gitInfo(); gitMap = Object.fromEntries((info.files || []).map((f) => [f.path, f.state])); } catch { gitMap = {}; }
  remarkTree();
  if (typeof scmChanged === 'function') scmChanged(info);
}

// ---------- split editor (a second file beside the first) ----------

let editor2 = null;
let splitPath = null;

function openToSide(path) {
  const t = tabs.get(path);
  if (!t) return;
  if (!editor2) {
    editor2 = monaco.editor.create($('editor2'), { ...editor.getRawOptions(), model: null });
    editor2.onDidFocusEditorText(() => { $('e2head').classList.add('focus'); });
    editor2.onDidBlurEditorText(() => { $('e2head').classList.remove('focus'); });
  }
  editor2.setModel(t.model);
  splitPath = path;
  $('e2name').textContent = path;
  document.body.classList.add('split');
  syncSplitVisibility();
  renderTabs();
  editor2.focus();
}
function closeSplit() {
  if (!editor2) return;
  editor2.setModel(null);
  splitPath = null;
  document.body.classList.remove('split');
  renderTabs();
}
// The split pane only makes sense while the normal editor is showing.
function syncSplitVisibility() {
  $('editor2-wrap').style.visibility = $('editor').style.visibility === 'hidden' ? 'hidden' : '';
}
const focusedTab = () => (editor2 && splitPath && editor2.hasTextFocus() ? tabs.get(splitPath) : tabs.get(activePath));
const userIsTypingIn = (t) => (editor.hasTextFocus() && editor.getModel() === t.model) || (!!editor2 && editor2.hasTextFocus() && editor2.getModel() === t.model);

function showTabMenu(ev, t) {
  const others = [...tabs.keys()].filter((p) => p !== t.path);
  showMenu(ev, [
    { label: 'Open to the side', run: () => openToSide(t.path) },
    '-',
    { label: 'Close', run: () => closeTab(t.path) },
    ...(others.length ? [{ label: 'Close the others', run: () => { for (const p of others) closeTab(p); } }] : []),
    '-',
    { label: 'Show in File Explorer', run: () => api.revealFolder(t.path).catch((e) => notice(cleanError(e), 'error')) },
  ]);
}

// Adds the Split button at the end of the tab bar each time it is redrawn.
function decorateTabs() {
  if (!tabs.size) return;
  const b = el('button', 'ghost tabsplit', splitPath ? 'Unsplit' : 'Split');
  b.title = splitPath ? 'Close the side editor' : 'Show this file in a second editor on the right. Right-click a tab to choose another file.';
  b.onclick = () => { if (splitPath) closeSplit(); else if (activePath) openToSide(activePath); };
  $('tabs').append(b);
}

// ---------- recent projects on the welcome screen ----------

// With no project open, the projects found on this computer are listed: in the left panel and,
// with where each one is and when it last changed, in the middle.
let homeShowAll = false;
let homeFinding = false;
const FOLDER_ICON = '<svg class="fi" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>';
const BRANCH_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>';
function changedAgo(ms) {
  if (!ms) return '';
  const min = Math.max(0, (Date.now() - ms) / 60000);
  const n = (v, word) => `${Math.round(v)} ${word}${Math.round(v) === 1 ? '' : 's'} ago`;
  if (min < 2) return 'Just now';
  if (min < 60) return n(min, 'minute');
  const h = min / 60;
  if (h < 24) return n(h, 'hour');
  const d = h / 24;
  if (d < 2) return 'Yesterday';
  if (d < 7) return n(d, 'day');
  if (d < 14) return 'Last week';
  if (d < 30) return n(d / 7, 'week');
  if (d < 60) return 'Last month';
  if (d < 365) return n(d / 30, 'month');
  return 'Over a year ago';
}
function shortPath(p, home) {
  let s = String(p);
  if (home && s.toLowerCase().startsWith(String(home).toLowerCase()) && (s.length === home.length || /[\\/]/.test(s.charAt(home.length)))) s = `~${s.slice(home.length)}`;
  return s.replace(/\\/g, '/');
}
async function newProject() {
  if (busy) return notice('The assistant is still working. Wait for it to finish, or stop it, then start a new project.');
  const name = await uiAsk({ title: 'New project', placeholder: 'Project name', ok: 'Create' });
  if (!name) return;
  try { await openFolder(await api.projectsCreate(name)); } catch (e) { notice(cleanError(e), 'error'); }
}

let recentsRun = 0;
async function renderRecents() {
  const run = ++recentsRun;
  const box = $('recents');
  const side = $('home-projects');
  let data = { list: [] };
  try { data = await api.projectsList(); } catch { /* none */ }
  if (run !== recentsRun) return; // a newer refresh has started
  const home = atHome && data.list.length > 0;
  document.body.classList.toggle('home-projects', home);
  $('welcome').classList.toggle('home', home);
  side.hidden = !home;
  $('new-project').hidden = !home;
  box.textContent = '';
  side.textContent = '';
  if (!home) {
    // Inside a project (or with nothing found): a short list of other recent folders, as before.
    let list = [];
    try { list = await api.recentFolders(); } catch { /* none */ }
    if (run !== recentsRun) return;
    box.textContent = '';
    list = list.filter((r) => !r.open).slice(0, 6);
    if (!list.length) return;
    box.append(el('div', 'rtitle', 'Recent projects'));
    for (const r of list) {
      const row = el('button', 'ghost ritem');
      row.title = r.path;
      const where = el('span', 'rpath'); where.append(el('bdi', null, r.path));
      row.append(el('span', 'rname', r.name), where);
      row.onclick = () => openFolder(r.path);
      box.append(row);
    }
    return;
  }
  $('reveal-folder').hidden = true;
  $('new-file').hidden = true;
  $('welcome-text').textContent = 'Pick up where you left off.';

  // left panel
  const head = el('div', 'hp-head');
  const plus = el('button', 'ghost icon', '+');
  plus.title = 'New project';
  plus.onclick = newProject;
  head.append(el('span', null, 'Projects'), plus);
  side.append(head);
  for (const p of data.list.slice(0, 60)) {
    const row = el('button', 'hp-row');
    row.innerHTML = FOLDER_ICON;
    row.append(el('span', null, p.name));
    row.title = p.path;
    row.onclick = () => openFolder(p.path);
    side.append(row);
  }

  // middle
  box.append(el('div', 'rtitle', 'Recent projects'));
  const shown = homeShowAll ? data.list : data.list.slice(0, 6);
  for (const p of shown) {
    const row = el('button', 'hrow');
    const left = el('div', 'hleft');
    left.append(el('div', 'hname', p.name), el('div', 'hpath', shortPath(p.path, data.home)));
    const meta = el('div', 'hmeta');
    if (p.branch) { const g = el('span', 'hbranch'); g.innerHTML = BRANCH_ICON; g.append(el('span', null, p.branch)); meta.append(g); }
    const when = changedAgo(p.changed);
    if (p.branch && when) meta.append(el('span', 'hsep', '·'));
    if (when) meta.append(el('span', null, when));
    row.append(left, meta);
    row.title = p.path;
    row.onclick = () => openFolder(p.path);
    box.append(row);
  }
  const links = el('div', 'hlinks');
  if (!homeShowAll && data.list.length > shown.length) {
    const more = el('button', 'hlink', `Show all ${data.list.length} projects`);
    more.onclick = () => { homeShowAll = true; renderRecents(); };
    links.append(more);
  }
  if (data.canFindMore) {
    // On a Mac the system asks before Documents, Desktop and Downloads can be read, so that is the person's choice.
    const find = el('button', 'hlink', homeFinding ? 'Looking…' : 'Find more projects');
    find.disabled = homeFinding;
    find.onclick = async () => { homeFinding = true; renderRecents(); try { await api.projectsFind(); } catch { /* list stays as it is */ } homeFinding = false; renderRecents(); };
    links.append(find);
  }
  if (links.childElementCount) box.append(links);
  const keys = el('div', 'home-keys');
  for (const [k, what] of [['Ctrl O', 'Open a folder'], ['Ctrl P', 'Go to file'], ['Ctrl L', 'Ask the assistant']]) { const s = el('span'); s.append(el('b', null, k), document.createTextNode(` ${what}`)); keys.append(s); }
  box.append(keys);
}

// ---------- wiring ----------

async function initUi2() {
  defineLightTheme();
  try { appInfo = await api.settingsGet(); } catch { /* defaults */ }
  applyLook();

  // Settings
  $('settings-open').onclick = openSettings;
  $('new-project').onclick = newProject;
  api.onProjectsChanged(() => renderRecents());
  $('settings').addEventListener('mousedown', (e) => { if (e.target === $('settings')) closeSettings(); });

  // Model panel
  for (const id of ['dot-orchestrator', 'dot-coder']) {
    const label = $(id).parentElement;
    label.classList.add('clickable');
    label.onclick = (e) => { e.stopPropagation(); toggleModelPanel(); };
  }
  api.onServersStatus(() => {
    if (!$('models-pop').hidden) renderModelPanel();
    // The small model set has no separate orchestrator: say so on its label.
    api.serversGet().then((s) => { $('dot-orchestrator').parentElement.title = s.models.orchestrator ? 'Click to manage the models' : 'This model size uses the coder for both jobs. Click to manage the models.'; }).catch(() => {});
  });
  window.addEventListener('mousedown', (e) => {
    if (!$('models-pop').hidden && !(e.target instanceof Element && e.target.closest('#models-pop, .model.clickable'))) $('models-pop').hidden = true;
  }, true);

  // Clickable file names in the chat
  $('messages').addEventListener('click', async (e) => {
    const t = e.target instanceof Element ? e.target.closest('.tool .target, .msg.assistant code') : null;
    if (!t || t.closest('pre')) return;
    if (await openFromChat(t.textContent)) e.preventDefault();
  });

  // All-changes review
  $('review-all').onclick = showAllChanges;

  // Split editor
  $('e2close').onclick = () => closeSplit();

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('settings').hidden) { e.preventDefault(); closeSettings(); }
      else if (!$('allchanges').hidden) { e.preventDefault(); closeAllChanges(); }
      else if (!$('models-pop').hidden) $('models-pop').hidden = true;
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key === ',') { e.preventDefault(); e.stopPropagation(); openSettings(); }
  }, true);

  // Keep the tree's git colours and the split pane in step with the rest of the app.
  const baseRefresh = refreshTree;
  window.refreshTree = async function refreshTreeAndGit() { await baseRefresh(); await refreshGit(); };
  const baseShowCenter = showCenter;
  window.showCenter = function showCenterAndSplit(which) { baseShowCenter(which); syncSplitVisibility(); };
  const baseCloseTab = closeTab;
  window.closeTab = function closeTabAndSplit(path, force) { if (path === splitPath) closeSplit(); return baseCloseTab(path, force); };
  api.onAgentEvent((e) => { if (e.type === 'changes') setTimeout(remarkTree, 0); if (e.type === 'done') refreshGit(); });
}

Object.assign(window.__ui, {
  openSettings, closeSettings, setSetting, toggleModelPanel, showAllChanges, closeAllChanges, openToSide, closeSplit,
  renderRecents, lineDiff, refreshGit, getInfo: () => appInfo, getSplit: () => splitPath,
});
