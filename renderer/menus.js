'use strict';
/* global $, el, api, editor, tabs, activePath, review, pendingChanges, isDirty, focusedTab, saveTab, renderTabs, notice, cleanError, uiConfirm, openFolder, closeProject, closeTab, closeReview, newItem, newProject, undoChange, refreshCleanTabs, refreshGit, toggleTerminal, showProblems, showSide, searchProject, openCommands, goToFile, openSettings, showMenu, hasFolder, atHome, git */
// The File, Edit and View menus. On macOS they are the system menu bar at the top of the screen;
// on Windows and Linux they sit in the window's title bar. Either way they run the same actions.

const MOD = api.platform === 'darwin' ? '⌘' : 'Ctrl+';
const SHIFT = api.platform === 'darwin' ? '⇧' : 'Shift+';
const fileName = (p) => String(p || '').split('/').pop();

async function saveAllFiles() {
  let failed = 0;
  for (const t of tabs.values()) { if (isDirty(t)) { try { await saveTab(t); } catch { failed++; } } }
  if (failed) notice(`${failed} file${failed === 1 ? '' : 's'} could not be saved.`, 'error');
}

// Put the open file back: first any typing that has not been saved, otherwise what the assistant
// changed in it. Always says what it is about to do and asks first.
async function revertFile() {
  const t = focusedTab();
  if (!t) return notice('Open a file first.');
  const name = fileName(t.path);
  if (isDirty(t) && !t.isNew) {
    if (!(await uiConfirm({ title: `Revert ${name}?`, body: 'Your unsaved typing in this file will be discarded and the saved version shown again.', ok: 'Revert', cancel: 'Keep my typing', danger: true }))) return;
    try {
      const disk = await api.readFile(t.path);
      t.model.setValue(disk);
      t.saved = t.model.getAlternativeVersionId();
      renderTabs();
    } catch (e) { notice(cleanError(e), 'error'); }
    return;
  }
  if (pendingChanges.some((c) => c.path === t.path)) {
    if (!(await uiConfirm({ title: `Revert ${name}?`, body: 'This puts the file back the way it was before the assistant changed it.', ok: 'Revert', cancel: 'Leave it', danger: true }))) return;
    return undoChange(t.path);
  }
  if (gitStateOf(t.path) === 'M') return revertToCommit();
  notice(`${name} has nothing to revert: it has no unsaved typing and no changes from the assistant.`);
}

const gitStateOf = (p) => { const f = (typeof git === 'object' && git && git.files ? git.files : []).find((x) => x.path === p); return f ? f.state : ''; };

// Throw away everything done to a file since the last commit.
async function revertToCommit(path) {
  const p = path || (focusedTab() && focusedTab().path);
  if (!p) return notice('Open a file first.');
  const state = gitStateOf(p);
  if (!state) return notice(`${fileName(p)} has not changed since the last commit.`);
  if (state === 'A') return notice(`${fileName(p)} is new and was never committed, so there is no earlier version to go back to.`);
  if (!(await uiConfirm({ title: `Revert ${fileName(p)} to the last commit?`, body: ['Every change to this file since the last commit will be lost, including unsaved typing.', 'This cannot be undone.'], ok: 'Revert', cancel: 'Leave it', danger: true }))) return;
  try {
    const r = await api.gitDiscard(p);
    if (!r.ok) return notice(r.message, 'error');
    const t = tabs.get(p);
    if (t) { try { const disk = await api.readFile(p); t.model.setValue(disk); t.saved = t.model.getAlternativeVersionId(); } catch { /* the file is gone */ } }
    if (review && review.git && review.path === p) closeReview(true);
    renderTabs();
    await refreshCleanTabs();
    if (typeof refreshGit === 'function') await refreshGit();
  } catch (e) { notice(cleanError(e), 'error'); }
}

const inEditor = (id) => { if (review) return; editor.focus(); editor.trigger('menu', id, null); };
const clip = (cmd) => { try { document.execCommand(cmd); } catch { /* not available here */ } };

// Every action a menu can run, by name (the macOS menu bar sends these names).
const MENU_ACTIONS = {
  newFile: () => newItem('', false),
  newFolder: () => newItem('', true),
  newProject: () => newProject(),
  openFolder: () => openFolder(),
  save: () => saveTab(focusedTab()).catch((e) => notice(`Could not save: ${cleanError(e)}`, 'error')),
  saveAll: () => saveAllFiles(),
  revert: () => revertFile(),
  revertCommit: () => revertToCommit(),
  closeTab: () => { if (review) closeReview(true); else if (activePath) closeTab(activePath); },
  closeProject: () => closeProject().catch((e) => notice(cleanError(e), 'error')),
  undo: () => inEditor('undo'),
  redo: () => inEditor('redo'),
  cut: () => clip('cut'),
  copy: () => clip('copy'),
  paste: () => clip('paste'),
  selectAll: () => { if (document.activeElement && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) document.activeElement.select(); else inEditor('editor.action.selectAll'); },
  find: () => inEditor('actions.find'),
  replace: () => inEditor('editor.action.startFindReplaceAction'),
  searchProject: () => searchProject(),
  goToFile: () => goToFile(),
  commands: () => openCommands(),
  toggleFiles: () => document.body.classList.toggle('no-sidebar'),
  sourceControl: () => showSide('scm'),
  terminal: () => toggleTerminal(),
  problems: () => showProblems(),
  settings: () => openSettings(),
};
function runMenu(id) { const fn = MENU_ACTIONS[id]; if (fn) Promise.resolve().then(fn).catch((e) => notice(cleanError(e), 'error')); }

// What each menu holds. `off` greys an item out when it cannot be used right now.
function menuItems(which) {
  const t = focusedTab();
  const project = hasFolder && !atHome;
  if (which === 'File') return [
    { label: 'New File…', id: 'newFile', off: !hasFolder },
    { label: 'New Folder…', id: 'newFolder', off: !hasFolder },
    { label: 'New Project…', id: 'newProject' },
    { label: 'Open Folder…', id: 'openFolder', keys: `${MOD}O` },
    '-',
    { label: 'Save', id: 'save', keys: `${MOD}S`, off: !t },
    { label: 'Save All', id: 'saveAll', off: !tabs.size },
    '-',
    { label: 'Revert File', id: 'revert', off: !t },
    { label: 'Revert File to Last Commit', id: 'revertCommit', off: !t || gitStateOf(t.path) !== 'M' },
    '-',
    { label: 'Close Tab', id: 'closeTab', keys: `${MOD}W`, off: !t && !review },
    { label: 'Close Project', id: 'closeProject', keys: `${MOD}${SHIFT}W`, off: !project },
  ];
  if (which === 'Edit') return [
    { label: 'Undo', id: 'undo', keys: `${MOD}Z` },
    { label: 'Redo', id: 'redo', keys: api.platform === 'darwin' ? '⇧⌘Z' : 'Ctrl+Y' },
    '-',
    { label: 'Cut', id: 'cut', keys: `${MOD}X` },
    { label: 'Copy', id: 'copy', keys: `${MOD}C` },
    { label: 'Paste', id: 'paste', keys: `${MOD}V` },
    { label: 'Select All', id: 'selectAll', keys: `${MOD}A` },
    '-',
    { label: 'Find', id: 'find', keys: `${MOD}F`, off: !t },
    { label: 'Replace', id: 'replace', keys: api.platform === 'darwin' ? '⌥⌘F' : 'Ctrl+H', off: !t },
    { label: 'Search Project', id: 'searchProject', keys: `${MOD}${SHIFT}F`, off: !hasFolder },
  ];
  return [
    { label: 'Command Palette', id: 'commands', keys: `${MOD}${SHIFT}P` },
    { label: 'Go to File', id: 'goToFile', keys: `${MOD}P`, off: !hasFolder },
    '-',
    { label: 'Files', id: 'toggleFiles', keys: `${MOD}B` },
    { label: 'Source Control', id: 'sourceControl', off: !project },
    { label: 'Terminal', id: 'terminal', keys: `${MOD}\`` },
    { label: 'Problems', id: 'problems' },
    '-',
    { label: 'Settings', id: 'settings', keys: `${MOD},` },
  ];
}

function initMenus() {
  api.onMenu((id) => runMenu(id));
  const bar = $('menubar');
  if (api.platform === 'darwin') { bar.hidden = true; return; } // macOS has them in the menu bar at the top of the screen
  let open = '';
  const closed = { menu: '', at: 0 }; // which menu just closed, and when
  const show = (btn) => {
    const r = btn.getBoundingClientRect();
    open = btn.dataset.menu;
    for (const b of bar.querySelectorAll('button')) b.classList.toggle('on', b === btn);
    showMenu({ preventDefault() {}, clientX: r.left, clientY: r.bottom + 2 }, menuItems(open).map((it) => (it === '-' ? it : { label: it.label, keys: it.keys, disabled: !!it.off, run: () => runMenu(it.id) })));
  };
  for (const btn of bar.querySelectorAll('button')) {
    btn.onmousedown = (e) => e.stopPropagation(); // the click that opens a menu must not also count as "clicked elsewhere"
    // Clicking the button of the menu that is open closes it (the press itself has just closed it; do not open it again).
    btn.onclick = (e) => { e.stopPropagation(); if (closed.menu === btn.dataset.menu && performance.now() - closed.at < 400) return; show(btn); };
    btn.onmouseenter = () => { if (open && open !== btn.dataset.menu && !$('ctx').hidden) show(btn); }; // slide along the bar like any menu bar
  }
  // When the menu closes, by choosing something or clicking away, the bar goes back to rest.
  new MutationObserver(() => { if ($('ctx').hidden) { if (open) { closed.menu = open; closed.at = performance.now(); } open = ''; for (const b of bar.querySelectorAll('button')) b.classList.remove('on'); } }).observe($('ctx'), { attributes: true, attributeFilter: ['hidden'] });
}

window.initMenus = initMenus;
window.revertToCommit = revertToCommit;
