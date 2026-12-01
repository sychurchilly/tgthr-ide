'use strict';
/* global $, el, api, monaco, editor, tabs, activePath, review, diffEditor, iconSvg, fileKind, openFile, openSettings, searchProject, expandTo, notice, cleanError, toggleTerminal, switchTermTab, showCenter, renderTabs, closeReview, pendingChanges, undoChange, openReview, append, scrollDown, hasFolder, atHome, refreshTree, uiConfirm */
// The parts of the editor that people coming from other editors look for in a particular place:
// the icon rail, the source-control view, the path above the file, the Problems list, and the
// branch, problem counts and file details in the status bar. All of it sits on top of what the
// editor already does; nothing here changes how files are opened, edited or saved.

// ---------- icon rail ----------

let sideView = 'files'; // 'files' | 'scm'
function showSide(view) {
  sideView = view;
  document.body.classList.toggle('view-scm', view === 'scm');
  document.body.classList.remove('no-sidebar');
  $('scm').hidden = view !== 'scm';
  $('rail-files').classList.toggle('on', view === 'files');
  $('rail-scm').classList.toggle('on', view === 'scm');
  if (view === 'scm') drawScm();
}
function initRail() {
  $('rail-files').onclick = () => {
    // Pressed while already on Files: hide or show the panel, as Ctrl+B does.
    if (sideView === 'files' && !document.body.classList.contains('no-sidebar')) document.body.classList.add('no-sidebar');
    else showSide('files');
    $('rail-files').classList.toggle('on', !document.body.classList.contains('no-sidebar'));
  };
  $('rail-search').onclick = () => searchProject();
  $('rail-scm').onclick = () => { if (sideView === 'scm' && !document.body.classList.contains('no-sidebar')) showSide('files'); else showSide('scm'); };
  $('rail-settings').onclick = () => openSettings();
}

// ---------- source control ----------

let git = { repo: false, branch: '', ahead: 0, behind: 0, files: [] };
let gitBusy = false;
async function scmChanged(given) {
  if ((atHome || !hasFolder) && sideView === 'scm') showSide('files');
  try { git = given || (await api.gitInfo()) || git; } catch { git = { repo: false, branch: '', ahead: 0, behind: 0, files: [] }; }
  const n = git.files.length;
  $('rail-scm-count').textContent = n ? String(n > 99 ? '99+' : n) : '';
  const b = $('status-branch');
  b.hidden = !git.repo;
  $('status-branch-name').textContent = `${git.branch || 'no branch'}${n ? '*' : ''}`;
  b.title = git.repo ? `Branch ${git.branch || '(none)'}${n ? ` · ${n} file${n === 1 ? '' : 's'} changed` : ' · nothing changed'}${git.ahead ? ` · ${git.ahead} to push` : ''}${git.behind ? ` · ${git.behind} to pull` : ''}\nClick for source control` : '';
  if (sideView === 'scm') drawScm();
}
const STATE_WORD = { M: 'Changed', A: 'New', D: 'Deleted' };
const scmSkip = new Set(); // files unticked in the list: left out of the next commit
let scmMsg = null; // the commit message box, kept across redraws so typing is never disturbed
function drawScm() {
  const box = $('scm');
  const hadFocus = !!scmMsg && document.activeElement === scmMsg;
  const sel = scmMsg ? [scmMsg.selectionStart, scmMsg.selectionEnd] : null;
  const scrolled = box.scrollTop;
  box.textContent = '';
  box.append(el('div', 'hp-head', 'Source control'));
  if (!hasFolder || atHome) { box.append(el('div', 'scm-note', 'Open a project to see its changes.')); return; }
  if (!git.repo) { box.append(el('div', 'scm-note', 'This project is not a git repository, or git is not installed.')); return; }
  const where = el('div', 'scm-branch');
  where.innerHTML = iconSvg('git');
  where.append(el('span', null, git.branch || 'no branch'));
  // Pull and push, with how many commits are waiting each way.
  const sync = async (which) => {
    if (gitBusy) return;
    gitBusy = which;
    drawScm();
    let r;
    try { r = await (which === 'pull' ? api.gitPull() : api.gitPush()); } catch (e) { r = { ok: false, message: cleanError(e) }; }
    gitBusy = false;
    notice(r.message, r.ok ? 'notice' : 'error');
    if (which === 'pull' && r.ok && typeof refreshTree === 'function') { await refreshTree(); if (typeof refreshCleanTabs === 'function') await refreshCleanTabs(); }
    await (typeof refreshGit === 'function' ? refreshGit() : scmChanged());
    drawScm();
  };
  const pullBtn = el('button', 'ghost scm-sync', gitBusy === 'pull' ? 'Pulling…' : `Pull${git.behind ? ` ↓${git.behind}` : ''}`);
  pullBtn.title = 'Bring in the latest commits from the server';
  pullBtn.disabled = !!gitBusy || !git.upstream;
  pullBtn.onclick = () => sync('pull');
  const pushBtn = el('button', 'ghost scm-sync', gitBusy === 'push' ? 'Pushing…' : `Push${git.ahead ? ` ↑${git.ahead}` : ''}`);
  pushBtn.title = git.upstream ? 'Send your commits to the server' : 'Publish this branch to the server';
  pushBtn.disabled = !!gitBusy;
  pushBtn.onclick = () => sync('push');
  where.append(el('span', 'spacer'), pullBtn, pushBtn);
  box.append(where);
  if (!git.files.length) { box.append(el('div', 'scm-note', 'Nothing has changed since the last commit.')); return; }
  if (!scmMsg) {
    scmMsg = el('textarea', 'scm-msg');
    scmMsg.placeholder = 'Message (what changed)';
    scmMsg.rows = 2;
    scmMsg.spellcheck = true;
    scmMsg.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); if (scmMsg.commit) scmMsg.commit(); } });
  }
  const msg = scmMsg;
  // Files unticked in the list are left out of the commit.
  for (const p of [...scmSkip]) if (!git.files.some((f) => f.path === p)) scmSkip.delete(p);
  const chosen = git.files.filter((f) => !scmSkip.has(f.path));
  const go = el('button', 'primary scm-commit', gitBusy === true ? 'Committing…' : `Commit ${chosen.length} file${chosen.length === 1 ? '' : 's'}`);
  go.disabled = !!gitBusy || !chosen.length;
  go.title = 'Commit the ticked files below (Ctrl+Enter)';
  const commit = async () => {
    if (gitBusy) return;
    if (!msg.value.trim()) { msg.focus(); return notice('Write a short message saying what changed, then commit.'); }
    if ([...tabs.values()].some((t) => t.model.getAlternativeVersionId() !== t.saved) && !(await uiConfirm({ title: 'Commit without your unsaved typing?', body: 'Some open files have changes that are not saved yet. Only what is saved will be committed.', ok: 'Commit anyway', cancel: 'Go back' }))) return;
    gitBusy = true;
    drawScm();
    let r;
    const picked = git.files.filter((f) => !scmSkip.has(f.path)).map((f) => f.path);
    if (!picked.length) { gitBusy = false; drawScm(); return notice('Tick at least one file to commit.'); }
    try { r = await api.gitCommit(msg.value, picked.length === git.files.length ? null : picked); } catch (e) { r = { ok: false, message: cleanError(e) }; }
    gitBusy = false;
    if (r.ok) {
      msg.value = '';
      notice(`Committed: ${r.message}`);
      if (review && review.git) closeReview(true); // what it compared against has just moved
    } else notice(r.message, 'error');
    await (typeof refreshGit === 'function' ? refreshGit() : scmChanged());
    drawScm();
  };
  go.onclick = commit;
  msg.commit = commit;
  box.append(msg, go, el('div', 'scm-count', `Changes · ${git.files.length}`));
  const list = el('div', 'scm-list');
  for (const f of git.files) {
    const row = el('div', `scm-row s-${f.state.toLowerCase()}`);
    row.tabIndex = 0;
    row.onkeydown = (e) => { if (e.key === 'Enter' && e.target === row) row.click(); };
    const name = f.path.split('/').pop();
    const dir = f.path.slice(0, f.path.length - name.length).replace(/\/$/, '');
    const icon = el('span', 'ficon');
    icon.innerHTML = iconSvg(fileKind(name));
    const tick = el('input', 'scm-tick');
    tick.type = 'checkbox';
    tick.checked = !scmSkip.has(f.path);
    tick.title = 'Include this file in the commit';
    tick.onclick = (e) => { e.stopPropagation(); if (tick.checked) scmSkip.delete(f.path); else scmSkip.add(f.path); drawScm(); };
    row.append(tick, icon, el('span', 'scm-name', name), el('span', 'scm-dir', dir));
    if (f.state === 'M' || f.state === 'D') {
      const back = el('span', 'scm-back', '↩');
      back.title = 'Revert this file to the last commit';
      back.onclick = (e) => { e.stopPropagation(); if (typeof revertToCommit === 'function') revertToCommit(f.path); };
      row.append(back);
    }
    row.append(el('span', 'scm-state', f.state === 'A' ? 'U' : f.state));
    row.title = `${f.path}\n${STATE_WORD[f.state] || 'Changed'} since the last commit. Click to see what changed.`;
    row.onclick = () => openGitDiff(f).catch((e) => notice(cleanError(e), 'error'));
    list.append(row);
  }
  box.append(list);
  box.scrollTop = scrolled;
  if (hadFocus) { msg.focus(); if (sel) { try { msg.setSelectionRange(sel[0], sel[1]); } catch { /* not placed yet */ } } }
}
// Show a file against the last commit, in the same view used for reviewing the assistant's changes.
async function openGitDiff(f) {
  if (f.state === 'D') return notice(`${f.path} was deleted since the last commit.`);
  const [before, now] = await Promise.all([f.state === 'A' ? null : api.gitOriginal(f.path), api.readFile(f.path)]);
  if (before === null && f.state === 'A') return openFile(f.path); // a new file has nothing to compare with
  if (review) closeReview(false);
  const cur = tabs.get(activePath);
  if (cur && editor.getModel() === cur.model) cur.viewState = editor.saveViewState();
  const stamp = Date.now();
  const original = monaco.editor.createModel(before ?? '', undefined, monaco.Uri.parse(`git-a-${stamp}:///${encodeURI(f.path)}`));
  const modified = monaco.editor.createModel(typeof now === 'string' ? now : (now && now.content) || '', undefined, monaco.Uri.parse(`git-b-${stamp}:///${encodeURI(f.path)}`));
  diffEditor.setModel({ original, modified });
  review = { path: f.path, original, modified, git: true };
  $('review-title').textContent = `Since the last commit · ${f.path}`;
  $('review-reject').hidden = true;
  $('review-accept').hidden = true;
  showCenter('diff');
  renderTabs();
}

// ---------- tabs and the path above the file ----------

const LANG_NAMES = { typescript: 'TypeScript', javascript: 'JavaScript', python: 'Python', json: 'JSON', html: 'HTML', css: 'CSS', scss: 'SCSS', less: 'Less', markdown: 'Markdown', plaintext: 'Plain Text', yaml: 'YAML', xml: 'XML', shell: 'Shell Script', powershell: 'PowerShell', go: 'Go', rust: 'Rust', java: 'Java', csharp: 'C#', cpp: 'C++', c: 'C', php: 'PHP', ruby: 'Ruby', sql: 'SQL', swift: 'Swift', kotlin: 'Kotlin', dockerfile: 'Dockerfile', ini: 'Ini', bat: 'Batch' };
function langName(model, path) {
  const id = model.getLanguageId();
  if (/\.tsx$/i.test(path)) return 'TypeScript React';
  if (/\.jsx$/i.test(path)) return 'JavaScript React';
  return LANG_NAMES[id] || `${id.charAt(0).toUpperCase()}${id.slice(1)}`;
}
// Called each time the tab bar is redrawn.
function familiarTabs() {
  const paths = [...tabs.keys()];
  [...document.querySelectorAll('#tabs .tab')].forEach((tab, i) => {
    const p = paths[i];
    if (!p || tab.querySelector('.ficon')) return;
    const icon = el('span', 'ficon');
    icon.innerHTML = iconSvg(fileKind(p.split('/').pop()));
    tab.prepend(icon);
  });
  const crumbs = $('crumbs');
  const t = !review && activePath ? tabs.get(activePath) : null;
  crumbs.hidden = !t;
  crumbs.textContent = '';
  $('status-indent').hidden = !t;
  $('status-enc').hidden = !t;
  $('status-lang').hidden = !t;
  if (!t) return;
  const parts = activePath.split('/');
  parts.forEach((part, i) => {
    if (i) crumbs.append(el('span', 'crumb-sep', '›'));
    const last = i === parts.length - 1;
    const c = el(last ? 'span' : 'button', `crumb${last ? ' here' : ''}`, part);
    if (!last) { const dir = parts.slice(0, i + 1).join('/'); c.title = `Show ${dir} in the file list`; c.onclick = () => { showSide('files'); expandTo(`${dir}/x`); refreshTree(); }; }
    crumbs.append(c);
  });
  const pos = editor.getPosition();
  if (pos) $('status-pos').textContent = `Ln ${pos.lineNumber}, Col ${pos.column}`;
  crumbs.scrollLeft = crumbs.scrollWidth;
  const o = t.model.getOptions();
  $('status-indent').textContent = `${o.insertSpaces ? 'Spaces' : 'Tab size'}: ${o.tabSize}`;
  $('status-lang').textContent = langName(t.model, activePath);
}

// ---------- problems ----------

let problemTimer = null;
function problemList() {
  const out = [];
  for (const m of monaco.editor.getModelMarkers({})) {
    if (m.severity < monaco.MarkerSeverity.Warning || m.resource.scheme !== 'file') continue;
    const t = [...tabs.values()].find((x) => x.model.uri.toString() === m.resource.toString());
    if (t) out.push({ path: t.path, line: m.startLineNumber, col: m.startColumn, text: m.message, error: m.severity === monaco.MarkerSeverity.Error });
  }
  return out.sort((a, b) => Number(b.error) - Number(a.error) || a.path.localeCompare(b.path) || a.line - b.line);
}
function drawProblems() {
  const list = problemList();
  const errors = list.filter((p) => p.error).length;
  const warns = list.length - errors;
  $('status-errors').textContent = String(errors);
  $('status-warns').textContent = String(warns);
  $('status-problems').classList.toggle('has', list.length > 0);
  $('term-tab-problems').textContent = list.length ? `Problems ${list.length}` : 'Problems';
  const box = $('problems');
  box.textContent = '';
  if (!list.length) { box.append(el('div', 'prob-none', 'No problems found in the files you have open.')); return; }
  for (const p of list) {
    const row = el('button', `prob${p.error ? ' err' : ''}`);
    row.append(el('span', 'prob-mark', p.error ? '⊗' : '⚠'), el('span', 'prob-text', p.text.split('\n')[0]), el('span', 'prob-where', `${p.path}:${p.line}`));
    row.title = `${p.text}\n${p.path}, line ${p.line}`;
    row.onclick = async () => { await openFile(p.path); editor.revealLineInCenter(p.line); editor.setPosition({ lineNumber: p.line, column: p.col }); editor.focus(); };
    box.append(row);
  }
}
function showProblems() {
  const panel = $('terminal-panel');
  if (panel.hidden) { panel.hidden = false; $('term-resizer').hidden = false; $('term-toggle').classList.add('on'); }
  switchTermTab('problems');
}

// ---------- what the assistant changed, summed up in the chat ----------

const turnFiles = new Set(); // files the assistant changed during the request in progress
function noteTurnEvent(e) {
  if (!e || replaying) return;
  if (e.type === 'file_written' && e.path) turnFiles.add(normPath(e.path));
  else if (e.type === 'tool' && e.phase === 'end' && e.ok !== false && /^(edit_file|write_file)$/.test(e.name) && e.args && e.args.path) turnFiles.add(normPath(e.args.path));
  else if (e.type === 'stopped' || e.type === 'error') turnFiles.clear();
}
async function editSummary(given) {
  let files = [];
  const mine = new Set(turnFiles);
  turnFiles.clear();
  try { files = given || (await api.changesStats()).filter((f) => mine.has(f.path)); } catch { return; }
  if (!files.length) return;
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  const box = el('div', 'msg edits');
  const head = el('div', 'edits-head');
  const undo = el('button', 'ghost', 'Undo');
  const view = el('button', 'ghost link', 'View changes');
  undo.title = files.length === 1 ? 'Put this file back the way it was' : `Put all ${files.length} of these files back the way they were`;
  const stale = () => { box.classList.add('stale'); undo.disabled = true; view.disabled = true; };
  const left = () => files.filter((f) => pendingChanges.some((c) => c.path === f.path));
  undo.onclick = async () => {
    // Only the files listed here, and only those still waiting to be kept or undone.
    for (const f of left()) await undoChange(f.path);
    if (!left().length) stale();
  };
  view.onclick = () => { const first = files.find((f) => pendingChanges.some((c) => c.path === f.path)); if (first) openReview(first.path); else stale(); };
  head.append(el('span', 'edits-title', `Edited ${files.length} file${files.length === 1 ? '' : 's'}`), el('span', 'plus', `+${added}`), el('span', 'minus', `−${removed}`), el('span', 'spacer'), undo, view);
  box.append(head);
  const show = files.slice(0, 6);
  for (const f of show) {
    const row = el('button', 'edits-row');
    const shown = el('span', 'edits-path'); shown.append(el('bdi', null, f.path));
    row.append(shown, el('span', 'plus', `+${f.added}`), el('span', 'minus', `−${f.removed}`));
    row.title = `See what changed in ${f.path}`;
    row.onclick = () => { if (pendingChanges.some((c) => c.path === f.path)) openReview(f.path); else openFile(f.path).catch(() => {}); };
    box.append(row);
  }
  if (files.length > show.length) box.append(el('div', 'edits-more', `and ${files.length - show.length} more`));
  append(box);
  scrollDown();
}

// ---------- on a Mac the shortcuts are Cmd, not Ctrl ----------
// The shortcuts already work with Cmd; this makes every label and tooltip say so. It runs over
// the window's own controls only, never over the editor, terminal, chat or anything typed.
const MAC_SKIP = '#editor, #diff, #editor2, #terminal, #terminal-agent, #messages, #problems, #preview, .monaco-editor, textarea, input, pre, code';
const macKeyText = (s) => s.replace(/\bCtrl\+Shift\+/g, '⇧⌘').replace(/\bCtrl\+/g, '⌘').replace(/\bCtrl (?=\S)/g, '⌘ ').replace(/^Ctrl$/, '⌘').replace(/^Shift$/, '⇧');
function macKeys(rootNode) {
  const walk = document.createTreeWalker(rootNode, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (/Ctrl|^Shift$/.test(n.nodeValue) && !(n.parentElement && n.parentElement.closest(MAC_SKIP)) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) });
  const hits = [];
  while (walk.nextNode()) hits.push(walk.currentNode);
  for (const n of hits) { const next = macKeyText(n.nodeValue); if (next !== n.nodeValue) n.nodeValue = next; }
  const scope = rootNode.nodeType === 1 ? rootNode : document.body;
  for (const elx of [scope, ...scope.querySelectorAll('[title*="Ctrl"]')]) {
    if (!elx.getAttribute || elx.closest(MAC_SKIP)) continue;
    const t = elx.getAttribute('title');
    if (t && t.includes('Ctrl')) elx.setAttribute('title', macKeyText(t));
  }
}
function initMacKeys() {
  if (api.platform !== 'darwin') return;
  macKeys(document.body);
  let queued = false;
  new MutationObserver(() => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; macKeys(document.body); }); })
    .observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['title'] });
}

// ---------- wiring ----------

function initFamiliar() {
  initRail();
  initMacKeys();
  $('status-branch').onclick = () => showSide('scm');
  $('status-problems').onclick = () => showProblems();
  $('term-tab-problems').onclick = () => switchTermTab('problems');
  api.onAgentEvent(noteTurnEvent);
  monaco.editor.onDidChangeMarkers(() => { clearTimeout(problemTimer); problemTimer = setTimeout(drawProblems, 250); });
  drawProblems();
  familiarTabs();
  scmChanged();
  // Changes made outside TGTHR (a commit or checkout in another window) show up when you come back.
  window.addEventListener('focus', () => { scmChanged(); });
}

window.initFamiliar = initFamiliar;
