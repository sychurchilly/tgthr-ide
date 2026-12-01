const { app, BrowserWindow, ipcMain, dialog, Menu, shell, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { Workspace } = require('./workspace');
const { Agent, health, complete, inlineEdit, friendlyError, configure: configureAgent, RULES_FILES } = require('./agent');
const { TIERS, LOCAL_SETS, LOCAL_NEEDS_GB, LOCAL_CONTEXT_TOKENS, AUTOCOMPLETE, fits, canRunLocal, canRunAutocomplete, recommended, resolveSet, modelsFor, totalBytes } = require('./tiers');
const { PROVIDERS, baseUrlOf, listModels } = require('./providers');
const { Secrets } = require('./secrets');
const http = require('http');
const { detectGpuMemory, gitStatus } = require('./platform');
const { ModelServers } = require('./servers');
const { Sensors } = require('./sensors');
const { chatToMarkdown } = require('./chatlog');

let win = null;
let setupWin = null; // the first-run setup window, shown before the editor
let ws = null;
let agent = null;
let servers = null;
let hardware = { gb: 0, source: 'not checked yet' };
let secrets = null;
let updateInfo = null;
const modelMeta = {}; // provider id -> { model id: context size }
let sensors = null;
let session = null; // { transcript: [], ui: {} } for the open folder
let saveTimer = null;
let approvalSeq = 0;
let inlineAbort = null;

const RULES_TEMPLATE = `# Project rules for TGTHR

Everything in this file is given to the AI on every request. Keep it short.

## About this project
<!-- One or two sentences: what it is, the framework, the language. -->

## Conventions
<!-- For example: use TypeScript, 2-space indentation, no new dependencies without asking. -->

## Check command
<!-- A command the coder should run after editing, for example: npm run build -->
`;
const approvals = new Map();
const briefWaits = new Map();

// ---------- terminal ----------

let pty = null;
try { pty = require('node-pty'); } catch (err) { console.error('Terminal backend failed to load:', err.message); }

let term = null;
function killTerm() {
  const p = term;
  term = null;
  try { p?.kill(); } catch { /* already gone */ }
}
function startTerm(cols, rows) {
  if (!pty) throw new Error('The terminal component could not be loaded.');
  killTerm();
  const onWindows = process.platform === 'win32';
  const p = pty.spawn(onWindows ? 'powershell.exe' : (process.env.SHELL || '/bin/zsh'), onWindows ? ['-NoLogo'] : ['-l'], {
    name: 'xterm-256color',
    cols: Math.max(2, cols | 0) || 80,
    rows: Math.max(1, rows | 0) || 24,
    cwd: ws ? ws.root : app.getPath('home'),
    // The agents TGTHR installed can be run by name here (for example "claude auth login").
    env: acp.agentEnv({ PATH: `${acp.launcherDir()}${path.delimiter}${process.env.PATH || process.env.Path || ''}` }),
  });
  term = p;
  p.onData((d) => { if (term === p) toWindow('term:data', d); });
  p.onExit(() => { if (term === p) { term = null; toWindow('term:exit'); } });
}

// ---------- app state (last folder, window size) ----------

// Bring across the data of a copy installed under the app's earlier name, before anything reads it.
if (!process.env.SPARK_USER_DATA) { try { require('./migrate.js').moveOldData(app.getPath('userData')); } catch { /* start fresh */ } }
const userDir = (...parts) => path.join(app.getPath('userData'), ...parts);
// Settings and window state. Read once and kept in memory; written to a temporary file and moved
// into place, with the previous copy kept as a backup. A read that fails (a file half-written by a
// crash, or locked by another program) falls back to the backup rather than starting from nothing.
let stateCache = null;
function readStateFile(file) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('not an object');
  return j;
}
function loadState() {
  if (stateCache) return stateCache;
  const file = userDir('state.json');
  try { stateCache = readStateFile(file); return stateCache; } catch { /* missing or damaged: try the backup */ }
  try { stateCache = readStateFile(`${file}.bak`); return stateCache; } catch { /* no usable backup */ }
  stateCache = {};
  return stateCache;
}
function saveState(patch) {
  stateCache = { ...loadState(), ...patch };
  const file = userDir('state.json');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(stateCache));
    try { if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`); } catch { /* the backup is a convenience */ }
    fs.renameSync(`${file}.tmp`, file);
  } catch { /* kept in memory for this run */ }
}

// ---------- app-wide settings and the model tier ----------

const DEFAULT_SETTINGS = {
  theme: 'dark', fontSize: 13, warmAt: 85, hotAt: 95,
  localModels: false,        // run a local model set (only offered on capable machines)
  localSet: 'swift',         // which set: 'swift' (Devstral coder) or 'thorough' (Inkling coder)
  localAutocomplete: false,  // run the small local autocomplete model
  provider: '',              // the cloud provider in use
  models: {},                // provider id -> chosen model id
  modelContext: {},          // "provider/model" -> context size in tokens, when the provider reports it
  customBaseUrl: '',
  cloudNoticeSeen: false,
  checkUpdates: true,        // ask GitHub for the latest version on start and a few times a day
};

function getSettings() {
  const st = loadState();
  const s = { ...DEFAULT_SETTINGS, ...(st.settings || {}) };
  if (s.setupDone === undefined) {
    // No setup flag at all means an install from before the setup screen existed (a new install
    // writes the flag on its very first start). Keep its local models working as they did, and show
    // the setup screen once so the owner sees the machine check and the new cloud options.
    s.setupDone = false;
    if (canRunLocal(hardware.gb)) { s.localModels = true; s.localAutocomplete = true; }
  }
  return s;
}

const localReady = () => getSettings().localModels && canRunLocal(hardware.gb);
const serverModels = () => { const s = getSettings(); return modelsFor({ gpuGB: hardware.gb, localModels: s.localModels, localAutocomplete: s.localAutocomplete, localSet: s.localSet }); };

// The cloud model to use, with its key. Throws a plain-language error if something is not set up.
function cloudBackend() {
  const s = getSettings();
  const p = PROVIDERS[s.provider];
  if (!p) throw new Error('No cloud provider is connected yet. Open Settings and connect one.');
  const apiKey = secrets.get(s.provider);
  if (!apiKey && !p.keyOptional) throw new Error(`${p.name} has no key saved. Open Settings to add one.`);
  const model = (s.models || {})[s.provider];
  if (!model) throw new Error(`Choose a ${p.name} model in Settings first.`);
  const baseUrl = p.kind === 'anthropic' ? '' : baseUrlOf(s.provider, s.customBaseUrl);
  if (p.kind !== 'anthropic' && !baseUrl) throw new Error('Enter the address of the custom service in Settings.');
  return { provider: s.provider, name: p.name, kind: p.kind, baseUrl, apiKey, model, contextTokens: (s.modelContext || {})[`${s.provider}/${model}`] || 128000 };
}

// null means "use the local models".
function backendFor(mode) {
  if (String(mode || '').startsWith('agent:')) {
    // A subscription plan answers chat requests only. For the small jobs TGTHR does itself
    // (editing a selection), use the local models or an API key if there is one.
    if (localReady()) return null;
    try { return cloudBackend(); } catch { throw new Error('This needs a local model or an API key. A subscription plan can only be used from the chat.'); }
  }
  if (mode === 'cloud' || !localReady()) return cloudBackend();
  return null;
}

const settingsInfo = () => {
  const s = getSettings();
  return {
    settings: s,
    store: !!process.windowsStore, // installed from the Microsoft Store
    hardware: { gb: Math.round(hardware.gb * 10) / 10, source: hardware.source },
    localNeedsGB: LOCAL_NEEDS_GB,
    canRunLocal: canRunLocal(hardware.gb),
    canRunAutocomplete: canRunAutocomplete(hardware.gb),
    localDownloadBytes: totalBytes(TIERS.large.models),
    defaultFolder: defaultProjectDir(),
    localSet: resolveSet(s.localSet, hardware.gb),
    recommended: recommended(hardware.gb),
    localSets: Object.entries(LOCAL_SETS).map(([id, set]) => ({
      id, name: set.name, summary: set.summary, short: set.short, coderName: set.coderName, needsGB: set.needsGB,
      fits: fits(id, hardware.gb),
      downloadBytes: totalBytes(set.models.filter((m) => !servers || !servers.modelPath(m))), // what is still missing
      installed: !!servers && set.models.every((m) => !!servers.modelPath(m)),
    })),
    autocompleteBytes: AUTOCOMPLETE.bytes,
    localReady: localReady(),
    localInstalled: !!servers && TIERS.large.models.every((m) => !!servers.modelPath(m)), // already downloaded
    secureStorage: secrets ? secrets.secure() : false,
    providers: Object.entries(PROVIDERS).map(([id, p]) => ({
      id, name: p.name, note: p.note || '', keyUrl: p.keyUrl || '', signIn: !!p.signIn, keyOptional: !!p.keyOptional,
      reportsCost: !!p.reportsCost, hasKey: secrets ? secrets.has(id) : false, model: (s.models || {})[id] || '', active: s.provider === id,
    })),
    update: updateInfo,
    version: app.getVersion(),
    platform: process.platform,
  };
};

// ----- sign in with OpenRouter (their official flow for desktop apps) -----
// The browser opens OpenRouter; after the user approves, OpenRouter sends a one-time code to a
// page served by this app on this computer, and the app exchanges the code for a key.
function signInOpenRouter() {
  const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      setTimeout(() => server.close(), 500);
      if (err) reject(err); else resolve(value);
    };
    const page = (title, text) => `<!doctype html><meta charset="utf-8"><title>TGTHR</title><body style="font-family:system-ui;background:#0d0e10;color:#e4e6eb;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center"><h2>${title}</h2><p style="color:#8b919c">${text}</p></div></body>`;
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
      const code = url.searchParams.get('code');
      if (!code || url.searchParams.get('state') !== state) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(page('Sign-in did not complete', 'Go back to TGTHR and try again.'));
        return finish(new Error('The sign-in was cancelled or did not match this request.'));
      }
      try {
        const r = await fetch('https://openrouter.ai/api/v1/auth/keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
          signal: AbortSignal.timeout(20000),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.key) throw new Error(`OpenRouter did not issue a key (${r.status}).`);
        const saved = secrets.set('openrouter', j.key);
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(page('Signed in', 'You can close this tab and go back to TGTHR.'));
        finish(null, { saved });
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end(page('Sign-in failed', 'Go back to TGTHR and try again.'));
        finish(err);
      }
    });
    const timer = setTimeout(() => finish(new Error('Sign-in timed out after five minutes.')), 5 * 60 * 1000);
    server.on('error', (err) => finish(err));
    server.listen(0, 'localhost', () => {
      const callback = `http://localhost:${server.address().port}/callback`;
      const url = `https://openrouter.ai/auth?callback_url=${encodeURIComponent(callback)}&code_challenge=${challenge}&code_challenge_method=S256&state=${state}`;
      shell.openExternal(url).catch((err) => finish(err));
    });
  });
}

// ----- new versions: look at the project's releases page, and tell the user if there is one -----
const repoSlug = () => { try { return String(require('./package.json').repository || '').replace(/^github:/, ''); } catch { return ''; } };
const TITLEBAR = {
  dark: { color: '#0d0e10', symbolColor: '#8b919c', height: 40 },
  light: { color: '#ffffff', symbolColor: '#5f6672', height: 40 },
};
function applyTitlebar(theme) {
  if (!win || win.isDestroyed()) return;
  const t = TITLEBAR[theme] || TITLEBAR.dark;
  win.setBackgroundColor(t.color);
  if (process.platform === 'win32') { try { win.setTitleBarOverlay(t); } catch { /* not supported on this window */ } }
}

function toWindow(channel, payload) {
  for (const w of [win, setupWin]) if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
}

const updater = require('./updater');
const acp = require('./acp');
const isNewer = updater.isNewer;
const currentVersion = () => process.env.SPARK_FAKE_VERSION || app.getVersion();

// What the Updates page shows. state: idle | checking | current | available | downloading | ready | installing | error
let update = { state: 'idle' };
let updateAbort = null;
function setUpdate(patch) {
  update = { ...update, ...patch };
  updateInfo = update.latest && update.newer ? { version: update.latest, url: update.url } : null;
  toWindow('update:status', update);
  toWindow('update', updateInfo);
  return update;
}

async function checkForUpdate(manual = false) {
  if (process.windowsStore) return update;
  if (!manual && !app.isPackaged) return update;
  if (!manual && getSettings().checkUpdates === false) return update; // switched off in Settings > Updates
  if (update.state === 'downloading' || update.state === 'installing') return update;
  if (!manual && update.state === 'ready') return update;
  setUpdate({ state: 'checking', message: '' });
  try {
    const r = await updater.check(repoSlug(), currentVersion());
    return setUpdate({ ...r, state: r.newer ? 'available' : 'current', checkedAt: Date.now(), file: null });
  } catch (err) {
    // A background check that fails stays quiet; one the user asked for says why.
    return setUpdate({ state: manual ? 'error' : 'idle', message: manual ? err.message : '' });
  }
}

async function downloadUpdate() {
  if (update.state === 'downloading') return update;
  if (!update.newer || !update.asset) throw new Error('There is no installer for this kind of computer in the latest release. Use the release page instead.');
  updateAbort = new AbortController();
  setUpdate({ state: 'downloading', received: 0, message: '' });
  try {
    let last = 0;
    const file = await updater.download(update.asset, userDir('updates'), (received) => {
      if (Date.now() - last < 400) return;
      last = Date.now();
      setUpdate({ received });
    }, updateAbort.signal);
    return setUpdate({ state: 'ready', file, received: update.asset.bytes });
  } catch (err) {
    return setUpdate({ state: 'error', message: err.message });
  }
}

async function installUpdate() {
  if (update.state !== 'ready' || !update.file || !fs.existsSync(update.file)) throw new Error('Download the update first.');
  if (agent?.busy) throw new Error('The assistant is still working. Wait for it to finish, or stop it, then install.');
  saveSessionNow();
  setUpdate({ state: 'installing' });
  try {
    const r = await updater.install(update.file, { shell, appImagePath: process.env.APPIMAGE });
    if (r.next === 'quit') setTimeout(() => app.quit(), 600);
    else if (r.next === 'relaunch') { app.relaunch({ execPath: process.env.APPIMAGE }); setTimeout(() => app.quit(), 300); }
    else setUpdate({ state: 'ready', message: r.message });
    return update;
  } catch (err) {
    return setUpdate({ state: 'error', message: `Could not start the installer: ${err.message}` });
  }
}

// ---------- sessions: chat, proposed edits and open tabs, saved per folder ----------

const sessionFile = (root) => userDir('sessions', `${crypto.createHash('sha1').update(root.toLowerCase()).digest('hex').slice(0, 16)}.json`);
const MAX_CHATS = 50;
const newChat = () => ({ id: `c${Date.now()}${Math.floor(Math.random() * 1000)}`, title: '', createdAt: Date.now(), updatedAt: Date.now(), transcript: [], agent: null });
const emptyUi = () => ({ tabs: [], activePath: null, think: false, orchestrator: true, review: false, mode: 'local', previewOpen: false, previewUrl: '' });

// A project's session holds several chats. "session.transcript" always points at the open chat's transcript.
function loadSession(root) {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(sessionFile(root), 'utf8')); } catch { /* first time in this folder */ }
  let chats = Array.isArray(data.chats)
    ? data.chats.filter((c) => c && typeof c.id === 'string' && Array.isArray(c.transcript))
    : [];
  if (!chats.length && Array.isArray(data.transcript) && data.transcript.length) {
    // Older single-chat format.
    const first = data.transcript.find((t) => t.type === 'user');
    chats = [{ ...newChat(), title: first ? String(first.text).slice(0, 60) : 'Earlier chat', transcript: data.transcript, agent: data.agent || null }];
  }
  if (!chats.length) chats = [newChat()];
  const active = chats.find((c) => c.id === data.activeId) || chats[chats.length - 1];
  return {
    chats,
    activeId: active.id,
    transcript: active.transcript,
    allow: Array.isArray(data.allow) ? data.allow.filter((c) => typeof c === 'string') : [],
    // The project's check (tests or similar) to run after the assistant changes files.
    check: data.check && typeof data.check === 'object' ? { command: String(data.check.command || '').slice(0, 300), enabled: !!data.check.enabled, confirmed: !!data.check.confirmed } : null,
    // Settings saved before version 2 predate auto-send: bring them to the current defaults once.
    ui: { ...emptyUi(), ...(data.ui || {}), ...((data.uiVersion || 0) < 2 ? { review: false, orchestrator: true } : {}) },
  };
}

const activeChat = () => session.chats.find((c) => c.id === session.activeId);

function saveSessionNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!ws || !session || !agent) return;
  try {
    const chat = activeChat();
    chat.transcript = session.transcript = session.transcript.slice(-800);
    chat.agent = agent.exportState();
    // Restore points hold copies of files, so only the open chat and the two most recent others keep them.
    const recent = new Set([...session.chats].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 3).map((c) => c.id));
    for (const c of session.chats) if (c.id !== chat.id && !recent.has(c.id) && c.agent) c.agent.checkpoints = [];
    const file = sessionFile(ws.root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const data = { root: ws.root, savedAt: new Date().toISOString(), uiVersion: 2, activeId: session.activeId, chats: session.chats, allow: session.allow, check: session.check || null, ui: session.ui };
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data));
    fs.renameSync(`${file}.tmp`, file);
  } catch (err) {
    console.error('Could not save the session:', err.message);
  }
}

// Make another chat the open one: park the current chat's state, then load the other into the agent.
function switchChat(chat) {
  if (agent.busy) throw new Error('Wait for the assistant to finish, or press Stop, before switching chats.');
  saveSessionNow();
  settleApprovals(false);
  session.activeId = chat.id;
  session.transcript = chat.transcript;
  agent.loadState(chat.agent);
  saveSoon();
}

function startNewChat() {
  if (agent.busy) agent.stop();
  const cur = activeChat();
  if (cur && !cur.transcript.length) { agent.loadState(null); return cur; } // already empty: reuse it
  saveSessionNow();
  const chat = newChat();
  session.chats.push(chat);
  if (session.chats.length > MAX_CHATS) {
    session.chats.sort((a, b) => a.updatedAt - b.updatedAt);
    session.chats = session.chats.slice(session.chats.length - MAX_CHATS);
  }
  settleApprovals(false);
  session.activeId = chat.id;
  session.transcript = chat.transcript;
  agent.loadState(null);
  saveSoon();
  return chat;
}

const chatList = () => [...session.chats]
  .filter((c) => c.transcript.length || c.id === session.activeId)
  .sort((a, b) => b.updatedAt - a.updatedAt)
  .map((c) => ({ id: c.id, title: c.title || 'New chat', updatedAt: c.updatedAt, active: c.id === session.activeId, messages: c.transcript.filter((t) => t.type === 'user').length }));
function saveSoon() {
  if (!saveTimer) saveTimer = setTimeout(saveSessionNow, 800);
}

// Keep a compact copy of what the chat panel showed, so it can be replayed after a restart.
function record(event) {
  if (!session) return;
  const t = session.transcript;
  if (event.type === 'retract') {
    const last = t[t.length - 1];
    if (last && last.type === 'token' && last.agent === event.agent) t.pop();
    return saveSoon();
  }
  if (event.type === 'token') {
    if (event.kind !== 'content') return;
    const last = t[t.length - 1];
    if (last && last.type === 'token' && last.agent === event.agent) last.text += event.text;
    else t.push({ type: 'token', agent: event.agent, kind: 'content', text: event.text });
  } else if (event.type === 'changes' || event.type === 'tool_stream' || event.type === 'context' || event.type === 'cmd' || event.type === 'brief_review' || event.type === 'phase' || event.type === 'usage' || event.type === 'speed' || event.type === 'plan' || event.type === 'file_written') {
    // the change list is saved with the agent state; live typing and the context meter are not replayed
  } else if (event.type === 'approval') {
    t.push({ type: 'notice', text: `Asked to run: ${event.command}` });
  } else {
    t.push(event);
  }
  saveSoon();
}

const sendAgentEvent = (event) => {
  if (event.type === 'brief_log') return logBrief(event.record);
  record(event);
  toWindow('agent:event', event);
  // If TGTHR is in the background, flash its taskbar button when it finishes or needs an answer.
  if (['done', 'error', 'approval', 'brief_review'].includes(event.type) && win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true);
};

// Show the improved prompt to the user and wait for them to send (possibly edited) or cancel it.
function requestBriefReview(text) {
  const id = ++approvalSeq;
  sendAgentEvent({ type: 'brief_review', id, text });
  return new Promise((resolve) => briefWaits.set(id, resolve));
}

// Every improved prompt is appended to a local file, with whether the user edited it and what the coder
// then changed. This is the raw material for testing or fine-tuning the classifier later.
function logBrief(record) {
  try {
    const file = userDir('training', 'briefs.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ project: ws ? ws.name : null, ...record }) + String.fromCharCode(10));
  } catch { /* logging must never break a chat */ }
}

function requestApproval(command, kind = 'command') {
  // Commands the user chose "Always run" for in this project go straight through.
  if (session && session.allow.includes(command)) return Promise.resolve(true);
  const id = ++approvalSeq;
  sendAgentEvent({ type: 'approval', id, command, kind });
  return new Promise((resolve) => approvals.set(id, { resolve, command }));
}
function settleApprovals(value) {
  for (const a of approvals.values()) a.resolve(value);
  approvals.clear();
  for (const resolve of briefWaits.values()) resolve({ ok: false, text: '' });
  briefWaits.clear();
}

// Windows and macOS do not tell names apart by case, and other editors write drive letters in lower case.
const samePath = (a, b) => { const x = path.resolve(String(a)); const y = path.resolve(String(b)); return process.platform === 'linux' ? x === y : x.toLowerCase() === y.toLowerCase(); };
function setRoot(root) {
  saveSessionNow();
  agent?.stop();
  acp.disposeAll(); // an installed agent works in one folder; the next request starts it in the new one
  settleApprovals(false);
  killTerm(); // the next terminal starts in the new folder
  ws = new Workspace(root);
  agent = new Agent(ws, { emit: sendAgentEvent, approve: requestApproval, reviewBrief: requestBriefReview });
  session = loadSession(ws.root);
  agent.loadState(activeChat().agent);
  const recents = [ws.root, ...(loadState().recents || []).filter((p) => !samePath(p, ws.root))].slice(0, 8);
  saveState({ root: ws.root, recents });
  watchProject();
}

// On macOS and Linux an app started from the Dock or menu gets a bare PATH, without what the person's
// shell adds (Homebrew, nvm, pyenv...). Ask their shell once, as an interactive login shell, what
// its PATH is, and use that for everything TGTHR starts: commands, checks, git, and the agents.
function usePersonsPath() {
  if (process.platform === 'win32') return;
  const shell = /\/(bash|zsh)$/.test(process.env.SHELL || '') ? process.env.SHELL : '';
  if (!shell) return;
  try {
    const { execFile } = require('child_process');
    const mark = '__TGTHR_PATH__';
    const child = execFile(shell, ['-ilc', `printf '%s' "${mark}$PATH${mark}"`], { timeout: 6000, env: { ...process.env, TERM: 'dumb' }, windowsHide: true }, (err, stdout) => {
      const m = new RegExp(`${mark}([^\\n]*?)${mark}`).exec(String(stdout || ''));
      if (!m || !m[1] || !m[1].includes('/')) return; // keep what we have
      const have = new Set(String(process.env.PATH || '').split(':').filter(Boolean));
      const merged = [...m[1].split(':').filter(Boolean), ...have].filter((p, i, all) => all.indexOf(p) === i);
      process.env.PATH = merged.join(':');
    });
    child.stdin?.end(); // an interactive shell must not sit waiting for typing
  } catch { /* the bare PATH still works for most things */ }
}

// ----- noticing changes made outside TGTHR -----
// A git pull, a formatter, another editor: the file list and open tabs follow along without the
// window having to be clicked first. Linux is left out: watching a whole folder tree there means
// one watcher per folder, which is too heavy for large projects (the list still refreshes when
// TGTHR is brought to the front).
let projectWatch = null;
let watchTimer = null;
let watchGitOnly = true;
let watchFirst = 0;   // when the burst now being collected began
let watchChecked = 0; // when the folder was last confirmed to still exist
const WATCH_IGNORE = /(^|\/)(node_modules|\.next|\.nuxt|\.turbo|\.cache|__pycache__|\.venv|\.pytest_cache|\.gradle)\//;
function stopWatching() {
  try { projectWatch?.close(); } catch { /* already closed */ }
  projectWatch = null;
  clearTimeout(watchTimer);
  watchFirst = 0;
}
function watchProject() {
  stopWatching();
  if (!ws || process.platform === 'linux') return;
  const watched = ws.root;
  try {
    projectWatch = fs.watch(watched, { recursive: true }, (_kind, file) => {
      // When the folder itself is deleted, Windows reports it endlessly under a "\\?\" name: stop listening.
      if (String(file || '').startsWith('\\\\?\\')) return stopWatching();
      if (Date.now() - watchChecked > 2000) { watchChecked = Date.now(); if (!fs.existsSync(watched)) return stopWatching(); }
      const f = String(file || '').replace(/\\/g, '/');
      if (WATCH_IGNORE.test(`${f}/`)) return; // dependencies and build output change constantly and are not shown as edits
      const inGit = /(^|\/)\.git\//.test(f) || f === '.git';
      if (inGit && !/(^|\/)\.git\/(HEAD|index|refs\/)/.test(f)) return; // git's own housekeeping
      if (!inGit) watchGitOnly = false;
      // Wait for a quiet half second, but never more than two seconds while changes keep coming.
      const now = Date.now();
      if (!watchFirst) watchFirst = now;
      clearTimeout(watchTimer);
      const fire = () => { const gitOnly = watchGitOnly; watchGitOnly = true; watchFirst = 0; toWindow('fs:changed', { gitOnly }); };
      watchTimer = setTimeout(fire, Math.max(0, Math.min(500, 2000 - (now - watchFirst))));
    });
    projectWatch.on('error', () => { try { projectWatch.close(); } catch { /* gone */ } projectWatch = null; });
  } catch { projectWatch = null; /* a drive that cannot be watched: refresh on focus still works */ }
}

// Where TGTHR works when no folder has been opened: DocumentsSpark Projects.
let defaultDirCache = ''; // worked out once per run
// ----- projects already on this computer -----
// Looked for quietly in the background; the list is kept in TGTHR's own settings file.
const projects = require('./projects.js');
let projectScan = null;
function refreshProjects(deep = false) {
  if (projectScan) return projectScan;
  const st = loadState();
  const wantDeep = deep || !!(st.projects && st.projects.deep);
  const own = defaultProjectDir();
  let made = []; // projects created in TGTHR's own folder
  try { made = fs.readdirSync(own, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => path.join(own, e.name)); } catch { /* none */ }
  projectScan = projects.scan({ deep: wantDeep, exclude: [app.getPath('userData')], never: [own], extra: [...(st.recents || []), ...made] })
    .then((list) => { saveState({ projects: { list, at: Date.now(), deep: wantDeep } }); toWindow('projects:changed', {}); return list; })
    .catch(() => [])
    .finally(() => { projectScan = null; });
  return projectScan;
}

function defaultProjectDir() {
  if (defaultDirCache) return defaultDirCache;
  const choices = [];
  // Documents can be missing or point at a disconnected network folder; asking for it can throw.
  if (!process.env.SPARK_USER_DATA) { try {
      const st = loadState();
      const known = [st.root, ...(st.recents || [])].filter((p) => typeof p === 'string' && /[\\/](Spark|TGTHR) Projects$/.test(p));
      if (process.platform === 'darwin') {
        // Someone already working in the folder under Documents keeps it; everyone else gets one beside their other folders.
        choices.push(known[0] || path.join(os.homedir(), 'TGTHR Projects'));
      } else {
        const docs = app.getPath('documents');
        const old = path.join(docs, 'Spark Projects');
        const now = path.join(docs, 'TGTHR Projects');
        choices.push(fs.existsSync(old) && !fs.existsSync(now) ? old : now);
      }
    } catch { /* fall through to TGTHR's own folder */ } }
  choices.push(userDir('Projects'));
  for (const dir of choices) {
    try { fs.mkdirSync(dir, { recursive: true }); defaultDirCache = dir; return dir; } catch { /* try the next place */ }
  }
  defaultDirCache = os.homedir();
  return defaultDirCache;
}

// home: true while working in TGTHR's own folder, which is what "no project open" means.
// What to run to check a project, worked out from the files it contains.
function detectCheck(root) {
  const has = (f) => fs.existsSync(path.join(root, f));
  try {
    if (has('package.json')) {
      const t = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts || {}).test;
      if (t && !/no test specified/i.test(t)) return 'npm test';
    }
  } catch { /* unreadable package.json: carry on */ }
  try {
    const isTest = (f) => /^test_.+\.py$|.+_test\.py$/.test(f);
    const inTests = has('tests') && fs.statSync(path.join(root, 'tests')).isDirectory() && fs.readdirSync(path.join(root, 'tests')).some(isTest);
    const py = process.platform === 'win32' ? 'python' : 'python3';
  if (has('pytest.ini') || has('conftest.py') || inTests || fs.readdirSync(root).some(isTest)) return `${py} -m pytest -q`;
  } catch { /* carry on */ }
  if (has('Cargo.toml')) return 'cargo test';
  if (has('go.mod')) return 'go test ./...';
  return '';
}

function checkInfo() {
  const saved = session.check || {};
  const detected = detectCheck(ws.root);
  return { command: saved.command || detected, detected, enabled: !!saved.enabled, confirmed: !!saved.confirmed };
}

// Counts from the output of common test runners, when they can be read.
function testCounts(out) {
  const num = (re) => { const m = re.exec(out); return m ? Number(m[1]) : null; };
  let passed = null, failed = null, total = null;
  const jest = /Tests:\s+(.*?)(\d+) total/.exec(out);
  // Vitest prints "Test Files  280 passed (280)" and then "Tests  3062 passed (3062)": the second is the one that counts.
  const vitest = /^\s*Tests\s+(.*)\((\d+)\)\s*$/m.exec(out);
  if (vitest && /passed|failed/.test(vitest[1])) {
    total = Number(vitest[2]);
    passed = Number((/(\d+) passed/.exec(vitest[1]) || [])[1] || 0);
    failed = Number((/(\d+) failed/.exec(vitest[1]) || [])[1] || 0);
  } else if (jest) { total = Number(jest[2]); failed = num(/Tests:.*?(\d+) failed/) || 0; passed = num(/Tests:.*?(\d+) passed/) || 0; }
  else if (/\d+ (passed|failed)(,| in |\s*$)/m.test(out)) { passed = num(/(\d+) passed/) || 0; failed = (num(/(\d+) failed/) || 0) + (num(/(\d+) errors?\b/) || 0); total = passed + failed; }
  else if (/^[#ℹ] pass \d+/m.test(out)) { passed = num(/^[#ℹ] pass (\d+)/m) || 0; failed = num(/^[#ℹ] fail (\d+)/m) || 0; total = passed + failed; }
  else if (/test result:/.test(out)) { passed = 0; failed = 0; for (const m of out.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)) { passed += Number(m[1]); failed += Number(m[2]); } total = passed + failed; }
  return total ? { passed, failed, total } : null;
}

// The command runs through the user's login shell on macOS and Linux, so tools installed with
// Homebrew, nvm and the like are found (an app started from the Dock gets only a minimal PATH).
const runningChecks = new Set();
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') { try { require('child_process').spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* already gone */ } }
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } } }
}
function runCheck(command, cwd) {
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    const started = Date.now();
    const win = process.platform === 'win32';
    const shell = win ? (process.env.ComSpec || 'cmd.exe') : (process.env.SHELL || '/bin/sh');
    const child = spawn(shell, win ? ['/d', '/s', '/c', `"${command}"`] : ['-lc', command], {
      cwd, windowsHide: true, windowsVerbatimArguments: win, detached: !win,
      env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    runningChecks.add(child);
    let out = '';
    let state = '';
    const add = (d) => { out = (out + d).slice(-400000); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      runningChecks.delete(child);
      const output = out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
      const ok = !state && code === 0;
      const n = testCounts(output);
      const summary = state === 'timeout' ? 'Check timed out after 3 minutes'
        : state === 'failed' ? 'The check could not be started'
          : ok ? (n ? `Tests passed, ${n.passed} of ${n.total}` : 'Check passed')
            : (n && n.failed ? `Tests failed, ${n.failed} of ${n.total}` : 'Check failed');
      resolve({ ok, command, summary, output: output.slice(-12000), ms: Date.now() - started });
    };
    // A test runner that never exits is stopped along with everything it started, and the result
    // is reported straight away rather than waiting on processes that may hold the output open.
    const timer = setTimeout(() => { state = 'timeout'; killTree(child); finish(-1); }, 180000);
    child.once('error', (e) => { state = 'failed'; add(String(e.message)); finish(-1); });
    child.once('exit', (code) => setTimeout(() => finish(code), 150));
  });
}

const publicState = () => (ws ? { root: ws.root, name: ws.name, home: path.resolve(ws.root) === path.resolve(defaultProjectDir()) } : { root: null, name: null, home: false });
const need = () => { if (!ws) throw new Error('Open a folder first.'); };

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle('app:state', () => publicState());
  ipcMain.handle('folder:open', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    if (!r.canceled && r.filePaths[0]) setRoot(r.filePaths[0]);
    return publicState();
  });
  ipcMain.handle('fs:list', (_e, rel) => { need(); return ws.listDir(rel); });
  ipcMain.handle('fs:read', (_e, rel) => { need(); return ws.readText(rel); });
  ipcMain.handle('fs:write', async (_e, rel, content) => { need(); const r = await ws.writeText(rel, content); try { acp.userSaved(ws.root, ws.rel(ws.abs(rel))); } catch { /* tracking only */ } return r; });
  // Show the project folder (or one item inside it) in File Explorer.
  ipcMain.handle('folder:reveal', async (_e, rel) => {
    need();
    if (rel) { shell.showItemInFolder(ws.abs(rel)); return true; }
    const err = await shell.openPath(ws.root);
    if (err) throw new Error(err);
    return true;
  });
  ipcMain.handle('clipboard:write', (_e, text) => { clipboard.writeText(String(text ?? '')); return true; });
  ipcMain.handle('health', () => health());
  ipcMain.handle('sensors:get', () => (sensors ? sensors.snapshot() : null));
  ipcMain.handle('complete', (_e, payload) => complete(payload || {}));

  ipcMain.handle('term:start', (_e, cols, rows) => { startTerm(cols, rows); return true; });
  ipcMain.handle('term:resize', (_e, cols, rows) => { try { term?.resize(Math.max(2, cols | 0), Math.max(1, rows | 0)); } catch { /* resize races are harmless */ } });
  ipcMain.handle('term:kill', () => killTerm());
  ipcMain.on('term:input', (_e, data) => { if (typeof data === 'string') term?.write(data); });

  ipcMain.handle('agent:send', (_e, payload) => {
    need();
    if (agent.busy) return false;
    const mode = String((payload && payload.mode) || '');
    // An installed agent (Claude Code, Codex, Gemini CLI...) carries out the request with its own tools.
    const external = mode.startsWith('agent:') ? acp.getAgent(mode.slice(6), ws.root, app.getVersion()) : null;
    if (!external) agent.setBackend(backendFor(mode)); // throws a clear message if nothing is set up
    const checkpointId = Date.now();
    const chat = activeChat();
    if (!chat.title) chat.title = String(payload.text || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    chat.updatedAt = Date.now();
    record({ type: 'user', text: String(payload.text || ''), checkpoint: checkpointId });
    if (external) agent.sendExternal({ ...payload, checkpointId }, external);
    else agent.send({ ...payload, checkpointId });
    return checkpointId;
  });
  ipcMain.handle('agent:stop', () => { agent?.stop(); settleApprovals(false); });
  // New chat: the current one is kept in the history.
  ipcMain.handle('agent:reset', () => { need(); acp.disposeAll(); startNewChat(); return true; });
  ipcMain.handle('acp:list', () => acp.listAgents());
  const agentScratch = () => { const d = userDir('agent-check'); fs.mkdirSync(d, { recursive: true }); return d; };
  // ----- sign-in inside TGTHR: the agent's own sign-in command, shown in a dialog -----
  let signProc = null;
  let signText = ''; // what the current sign-in has printed, with colour codes removed
  const stopSignIn = () => { const p = signProc; signProc = null; if (p) { try { p.kill(); } catch { /* already ended */ } } };
  ipcMain.handle('signin:start', (e, id, cols, rows) => {
    const spec = acp.AGENTS[String(id)];
    if (!spec || !spec.signIn) throw new Error('This agent has no sign-in command.');
    stopSignIn();
    const c = acp.cliCommand(spec.signIn.cli);
    if (!c) throw new Error(`${spec.name} is still being installed. Try again in a moment.`);
    const args = [...c.args, ...spec.signIn.args];
    const env = acp.agentEnv({ ...c.env, PATH: `${acp.launcherDir()}${path.delimiter}${process.env.PATH || process.env.Path || ''}` });
    const to = e.sender;
    const send = (msg) => { if (!to.isDestroyed()) to.send('signin:event', msg); };
    signText = '';
    const seen = (d) => { signText = (signText + String(d).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')).slice(-8000); };
    let p;
    if (pty) {
      p = pty.spawn(c.cmd, args, { name: 'xterm-256color', cols: Math.max(20, cols | 0) || 90, rows: Math.max(6, rows | 0) || 18, cwd: agentScratch(), env });
      p.onData((d) => { if (signProc === p) { seen(d); send({ type: 'data', data: d }); } });
      p.onExit(() => { if (signProc === p) { signProc = null; send({ type: 'exit' }); } });
    } else {
      // No terminal component on this system: run it as a plain background program instead.
      const child = require('child_process').spawn(c.cmd, args, { cwd: agentScratch(), env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      p = { write: (d) => { try { child.stdin.write(d); } catch { /* ended */ } }, kill: () => { try { child.kill(); } catch { /* ended */ } } };
      for (const s of [child.stdin, child.stdout, child.stderr]) s.on('error', () => {});
      const on = (d) => { if (signProc === p) { seen(d); send({ type: 'data', data: String(d) }); } };
      child.stdout.on('data', on);
      child.stderr.on('data', on);
      const end = () => { if (signProc === p) { signProc = null; send({ type: 'exit' }); } };
      child.once('exit', end);
      child.once('error', end);
    }
    signProc = p;
    if (spec.signIn.type) setTimeout(() => { if (signProc === p) p.write(spec.signIn.type); }, 4500);
    return true;
  });
  ipcMain.on('signin:input', (_e, d) => { if (typeof d === 'string') signProc?.write(d); });
  ipcMain.handle('signin:stop', () => { stopSignIn(); return true; });
  ipcMain.handle('acp:signInCancel', () => { acp.cancelSignIn(); return true; });
  // Opens a sign-in address in the browser, but only one the agent's own sign-in printed.
  ipcMain.handle('signin:open', (_e, url) => {
    const u = String(url || '');
    if (!/^https:\/\//.test(u) || !signText.includes(u)) throw new Error('That link cannot be opened from here.');
    return shell.openExternal(u);
  });

  // ----- the agents are part of the installation: fetch any that are not here yet -----
  ipcMain.handle('agents:missing', () => acp.missingAgents().map((id) => ({ id, name: acp.AGENTS[id].name, approxMB: acp.AGENTS[id].approxMB })));
  ipcMain.handle('agents:installMissing', () => installMissingAgents());

  ipcMain.handle('acp:install', async (_e, id) => {
    const r = await acp.installAgent(String(id), (bytes) => toWindow('acp:progress', { id, bytes }));
    return { ...r, agents: acp.listAgents() };
  });
  ipcMain.handle('acp:remove', (_e, id) => { acp.removeAgent(String(id)); return acp.listAgents(); });
  // Checks and sign-ins run in a scratch folder, never in the user's project.
  ipcMain.handle('acp:choose', async (_e, id, kind, value) => {
    try { return await acp.chooseOption(String(id), String(kind), String(value), agentScratch(), app.getVersion()); }
    finally { saveState({ agentPrefs: acp.getPrefs() }); }
  });
  ipcMain.handle('acp:status', (_e, id) => acp.accountStatus(String(id), agentScratch(), app.getVersion()));
  ipcMain.handle('acp:signOut', async (_e, id) => { await acp.signOut(String(id), agentScratch(), app.getVersion()); acp.disposeAll(); return acp.accountStatus(String(id), agentScratch(), app.getVersion()); });
  ipcMain.handle('acp:signIn', async (_e, id) => {
    const r = await acp.signIn(String(id), agentScratch(), app.getVersion());
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
    return r;
  });
  ipcMain.handle('chats:list', () => (session ? chatList() : []));
  ipcMain.handle('chats:open', (_e, id) => {
    need();
    const chat = session.chats.find((c) => c.id === id);
    if (!chat) throw new Error('That chat no longer exists.');
    if (chat.id !== session.activeId) { acp.disposeAll(); switchChat(chat); }
    return true;
  });
  ipcMain.handle('chats:delete', (_e, id) => {
    need();
    if (id === session.activeId) {
      if (agent.busy) agent.stop();
      acp.disposeAll(); // a plan's agent must not carry on into the next chat
      const chat = activeChat();
      chat.transcript.length = 0;
      chat.title = '';
      agent.loadState(null);
    } else {
      session.chats = session.chats.filter((c) => c.id !== id);
    }
    saveSoon();
    return true;
  });
  // Save the open chat as a readable Markdown log (for reviewing what went wrong).
  ipcMain.handle('chats:export', async () => {
    need();
    saveSessionNow();
    const chat = activeChat();
    if (!chat.transcript.length) throw new Error('This chat is empty.');
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const r = await dialog.showSaveDialog(win, {
      title: 'Export chat log',
      defaultPath: path.join(app.getPath('documents'), 'tgthr-chat-' + stamp + '.md'),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, chatToMarkdown({ root: ws.root, chat, agentState: chat.agent }), 'utf8');
    shell.showItemInFolder(r.filePath);
    return r.filePath;
  });
  ipcMain.handle('agent:brief', (_e, id, ok, text) => {
    const resolve = briefWaits.get(id);
    if (!resolve) return;
    briefWaits.delete(id);
    resolve({ ok: !!ok, text: String(text || '') });
  });
  ipcMain.handle('training:reveal', () => { const f = userDir('training', 'briefs.jsonl'); if (fs.existsSync(f)) shell.showItemInFolder(f); return fs.existsSync(f) ? f : null; });
  ipcMain.handle('agent:context', () => (agent ? agent.contextInfo() : null));
  ipcMain.handle('agent:compact', async (_e, mode) => {
    need();
    if (agent.busy) throw new Error('Wait for the assistant to finish before compacting.');
    agent.busy = true;
    try {
      agent.setBackend(backendFor(mode));
      const done = await agent.compact();
      if (done) record({ type: 'notice', text: 'Chat compacted: the earlier conversation was replaced by a summary to free up space.' });
      saveSoon();
      return { done, ...agent.contextInfo() };
    } catch (err) {
      throw new Error(friendlyError(err));
    } finally {
      agent.busy = false;
    }
  });
  ipcMain.handle('agent:approve', (_e, id, ok, always) => {
    const a = approvals.get(id);
    if (!a) return;
    if (ok && always && session && !session.allow.includes(a.command)) { session.allow.push(a.command); saveSoon(); }
    a.resolve(!!ok);
    approvals.delete(id);
  });

  // Files: listing, search, create, rename, delete (to the Recycle Bin).
  ipcMain.handle('fs:files', () => { need(); return ws.listFiles(); });
  ipcMain.handle('fs:search', (_e, query) => { need(); return ws.search(query, 200); });
  ipcMain.handle('fs:create', (_e, rel, isDir) => { need(); return ws.create(rel, !!isDir); });
  ipcMain.handle('fs:rename', async (_e, from, to) => { need(); const r = await ws.rename(from, to); try { agent.pathMoved(ws.rel(ws.abs(from)), r); saveSoon(); } catch { /* tracking only */ } return r; });
  ipcMain.handle('fs:trash', async (_e, rel) => {
    need();
    const p = ws.abs(rel);
    if (p.toLowerCase() === ws.root.toLowerCase()) throw new Error('Refusing to delete the project folder');
    try { agent.pathRemoved(ws.rel(p)); saveSoon(); } catch { /* tracking only */ }
    await shell.trashItem(p);
    return true;
  });

  // Project rules: open the rules file, creating a starter one if the project has none.
  ipcMain.handle('rules:open', async () => {
    need();
    for (const name of RULES_FILES) if (await ws.exists(name)) return name;
    await ws.writeText('TGTHR.md', RULES_TEMPLATE);
    return 'TGTHR.md';
  });

  // Checkpoints: put the project's files back to how they were before a message.
  ipcMain.handle('checkpoint:restore', async (_e, id) => {
    need();
    if (agent.busy) throw new Error('Wait for the assistant to finish, or press Stop, before restoring.');
    const out = await agent.restoreCheckpoint(id);
    record({ type: 'notice', text: `Restored ${out.length} file${out.length === 1 ? '' : 's'} to an earlier point.` });
    saveSoon();
    return out;
  });

  // Inline edit (Ctrl+K): one request at a time, streamed back to the editor.
  ipcMain.handle('inline:edit', async (_e, payload) => {
    inlineAbort?.abort();
    const ac = (inlineAbort = new AbortController());
    try {
      const backend = backendFor(payload && payload.mode);
      const r = await inlineEdit(payload || {}, (t) => toWindow('inline:token', t), ac.signal, backend);
      if (backend && agent) { agent.setBackend(backend); agent.addSpend(r.usage); saveSoon(); }
      return { ok: true, text: r.text };
    } catch (err) {
      if (ac.signal.aborted) return { ok: false, cancelled: true };
      return { ok: false, error: friendlyError(err) };
    } finally {
      if (inlineAbort === ac) inlineAbort = null;
    }
  });
  ipcMain.handle('inline:cancel', () => { inlineAbort?.abort(); });

  ipcMain.handle('changes:list', () => (agent ? agent.listChanges() : []));
  ipcMain.handle('changes:stats', () => (agent ? agent.changeStats() : []));
  ipcMain.handle('changes:get', (_e, rel) => agent?.getChange(rel) || null);
  ipcMain.handle('changes:setOriginal', (_e, rel, text) => { const ok = agent ? agent.setOriginal(String(rel), String(text)) : false; saveSoon(); return ok; });

  // ----- project check: run the project's tests after the assistant changes files -----
  ipcMain.handle('check:get', () => (session && ws ? checkInfo() : null));
  ipcMain.handle('check:set', (_e, patch) => {
    if (!session || !ws) return null;
    const cur = checkInfo();
    const p = patch && typeof patch === 'object' ? patch : {};
    session.check = {
      command: typeof p.command === 'string' ? p.command.trim().slice(0, 300) : cur.command,
      enabled: typeof p.enabled === 'boolean' ? p.enabled : cur.enabled,
      confirmed: typeof p.confirmed === 'boolean' ? p.confirmed : cur.confirmed,
    };
    saveSoon();
    return checkInfo();
  });
  ipcMain.handle('check:run', () => {
    const c = session && ws ? checkInfo() : null;
    if (!c || !c.command) return null;
    return runCheck(c.command, ws.root);
  });
  ipcMain.handle('changes:keep', (_e, rel) => { agent?.keepChange(rel || null); saveSoon(); });
  ipcMain.handle('changes:undo', async (_e, rel, force) => { need(); const r = await agent.undoChange(rel || null, !!force); saveSoon(); return r; });

  ipcMain.handle('session:get', () => (session ? { transcript: session.transcript, ui: session.ui, busy: !!agent?.busy } : null));
  ipcMain.handle('session:ui', (_e, ui) => {
    if (!session || !ui || typeof ui !== 'object') return;
    session.ui = {
      tabs: Array.isArray(ui.tabs) ? ui.tabs.filter((p) => typeof p === 'string').slice(0, 40) : [],
      activePath: typeof ui.activePath === 'string' ? ui.activePath : null,
      think: !!ui.think,
      orchestrator: !!ui.orchestrator,
      review: !!ui.review,
      mode: ui.mode === 'cloud' ? 'cloud' : /^agent:[a-z]+$/.test(String(ui.mode)) ? ui.mode : 'local',
      previewOpen: !!ui.previewOpen,
      previewUrl: typeof ui.previewUrl === 'string' ? ui.previewUrl.slice(0, 500) : '',
    };
    saveSoon();
  });

  ipcMain.handle('servers:get', () => servers.snapshot());
  ipcMain.handle('servers:stop', (_e, key) => servers.stopOne(String(key)));
  ipcMain.handle('servers:start', (_e, key) => { servers.startOne(String(key)); });
  ipcMain.handle('servers:restart', (_e, key) => { servers.restartOne(String(key)); });

  ipcMain.handle('settings:get', () => settingsInfo());
  ipcMain.handle('settings:set', async (_e, patch) => {
    const before = getSettings();
    const next = { ...before };
    const p = patch && typeof patch === 'object' ? patch : {};
    if (p.theme === 'dark' || p.theme === 'light') next.theme = p.theme;
    if (typeof p.checkUpdates === 'boolean') next.checkUpdates = p.checkUpdates;
    if (Number.isFinite(p.fontSize)) next.fontSize = Math.max(10, Math.min(24, Math.round(p.fontSize)));
    if (Number.isFinite(p.warmAt)) next.warmAt = Math.max(40, Math.min(110, Math.round(p.warmAt)));
    if (Number.isFinite(p.hotAt)) next.hotAt = Math.max(next.warmAt + 1, Math.min(120, Math.round(p.hotAt)));
    if (typeof p.localModels === 'boolean') next.localModels = p.localModels && canRunLocal(hardware.gb);
    if (LOCAL_SETS[p.localSet] && fits(p.localSet, hardware.gb)) next.localSet = p.localSet;
    if (typeof p.localAutocomplete === 'boolean') next.localAutocomplete = p.localAutocomplete && canRunAutocomplete(hardware.gb);
    if (p.provider === '' || PROVIDERS[p.provider]) next.provider = p.provider;
    if (typeof p.customBaseUrl === 'string') next.customBaseUrl = p.customBaseUrl.trim().slice(0, 300);
    if (typeof p.setupDone === 'boolean') next.setupDone = p.setupDone;
    if (typeof p.cloudNoticeSeen === 'boolean') next.cloudNoticeSeen = p.cloudNoticeSeen;
    // A sign-in that needs the terminal, started in setup: only an agent's own login command is accepted.
    if (typeof p.pendingSignIn === 'string') next.pendingSignIn = ''; // no longer used: sign-in happens in a dialog
    saveState({ settings: next });
    if (next.theme !== before.theme) applyTitlebar(next.theme);
    if (next.localModels !== before.localModels || next.localAutocomplete !== before.localAutocomplete || next.localSet !== before.localSet) {
      if (agent?.busy) agent.stop();
      servers.setModels(serverModels()); // not awaited: progress shows in the model panel
    }
    return settingsInfo();
  });

  // ----- cloud providers -----
  ipcMain.handle('cloud:setKey', (_e, id, key) => {
    if (!PROVIDERS[id]) throw new Error('Unknown provider.');
    const saved = secrets.set(id, key);
    return { saved, info: settingsInfo() };
  });
  ipcMain.handle('cloud:removeKey', (_e, id) => {
    secrets.remove(String(id));
    const s = getSettings();
    if (s.provider === id && !PROVIDERS[id]?.keyOptional) saveState({ settings: { ...s, provider: '' } });
    return settingsInfo();
  });
  ipcMain.handle('cloud:signIn', async (_e, id) => {
    if (id !== 'openrouter') throw new Error('Sign-in is only available for OpenRouter.');
    const r = await signInOpenRouter();
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
    return { saved: r.saved, info: settingsInfo() };
  });
  ipcMain.handle('cloud:models', async (_e, id) => {
    const p = PROVIDERS[id];
    if (!p) throw new Error('Unknown provider.');
    const s = getSettings();
    const apiKey = secrets.get(id);
    if (!apiKey && !p.keyOptional) throw new Error(`Add a ${p.name} key first.`);
    const list = await listModels({ provider: id, apiKey, customBaseUrl: s.customBaseUrl });
    modelMeta[id] = Object.fromEntries(list.filter((m) => m.context).map((m) => [m.id, m.context]));
    return list;
  });
  ipcMain.handle('cloud:setModel', (_e, id, model) => {
    if (!PROVIDERS[id]) throw new Error('Unknown provider.');
    const s = getSettings();
    const models = { ...(s.models || {}), [id]: String(model || '') };
    const modelContext = { ...(s.modelContext || {}) };
    const ctx = modelMeta[id] && modelMeta[id][model];
    if (ctx) modelContext[`${id}/${model}`] = ctx;
    saveState({ settings: { ...s, models, modelContext, provider: s.provider || id } });
    return settingsInfo();
  });
  // Links the app is allowed to open in the browser: provider key pages and this project's own pages.
  ipcMain.handle('open:external', (_e, url) => {
    const u = String(url || '');
    const allowed = Object.values(PROVIDERS).some((p) => p.keyUrl && p.keyUrl === u) || (repoSlug() && u.startsWith(`https://github.com/${repoSlug()}/`));
    if (!allowed) throw new Error('That link cannot be opened from here.');
    return shell.openExternal(u);
  });

  ipcMain.handle('projects:list', () => {
    const p = loadState().projects || {};
    // An entry not yet looked at (macOS: under a folder the system asks about) is listed as it is, without touching the disk.
    return { list: (p.list || []).filter((x) => x && (x.unchecked || fs.existsSync(x.path)) && !(ws && samePath(ws.root, x.path))), scanning: !!projectScan, canFindMore: process.platform === 'darwin' && !p.deep, home: os.homedir() };
  });
  ipcMain.handle('projects:find', async () => { if (projectScan) await projectScan; await refreshProjects(true); return true; });
  ipcMain.handle('projects:create', (_e, name) => {
    const clean = String(name || '').trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/[. ]+$/, '').slice(0, 80);
    if (!clean) throw new Error('Give the project a name.');
    const dir = path.join(defaultProjectDir(), clean);
    // A folder left empty by an earlier attempt can be used; anything with content is someone's project.
    if (fs.existsSync(dir) && (!fs.statSync(dir).isDirectory() || fs.readdirSync(dir).length)) throw new Error('There is already a project with that name.');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  });
  ipcMain.handle('folder:recent', () => (loadState().recents || []).filter((p) => fs.existsSync(p) && path.resolve(p) !== path.resolve(defaultProjectDir()) && !/^(Spark|TGTHR) Projects$/.test(path.basename(p))).map((p) => ({ path: p, name: path.basename(p), open: !!ws && ws.root === p })));
  ipcMain.handle('folder:openPath', (_e, p) => {
    if (typeof p === 'string' && fs.existsSync(p) && fs.statSync(p).isDirectory()) setRoot(p);
    refreshProjects(); // keeps the list and its dates current
    return publicState();
  });
  const git = require('./git.js');
  ipcMain.handle('git:status', async () => (ws ? Object.fromEntries((await git.info(ws.root)).files.map((f) => [f.path, f.state])) : {}));
  const noRepo = { repo: false, branch: '', ahead: 0, behind: 0, files: [] };
  ipcMain.handle('git:info', () => (ws && path.resolve(ws.root) !== path.resolve(defaultProjectDir()) ? git.info(ws.root) : noRepo));
  ipcMain.handle('git:original', (_e, rel) => { if (!ws || !String(rel || '').trim()) return null; return git.original(ws.root, ws.rel(ws.abs(String(rel)))); });
  const noProject = { ok: false, message: 'No project is open.' };
  ipcMain.handle('git:commit', (_e, message, files) => (ws ? git.commit(ws.root, message, Array.isArray(files) ? files.map((f) => ws.rel(ws.abs(String(f)))) : null) : noProject));
  ipcMain.handle('git:pull', () => (ws ? git.pull(ws.root) : noProject));
  ipcMain.handle('git:push', () => (ws ? git.push(ws.root) : noProject));
  ipcMain.handle('git:discard', (_e, rel) => (ws && String(rel || '').trim() ? git.discard(ws.root, ws.rel(ws.abs(String(rel)))) : noProject));
  ipcMain.handle('servers:download', () => { servers.downloadMissing(); });
  ipcMain.handle('servers:cancel', () => { servers.cancelDownload(); });
  ipcMain.handle('servers:retry', () => { servers.retry(); });

  // ----- updates -----
  ipcMain.handle('update:get', () => ({ ...update, current: currentVersion() }));
  ipcMain.handle('update:check', () => checkForUpdate(true));
  ipcMain.handle('update:download', () => downloadUpdate());
  ipcMain.handle('update:cancel', () => { updateAbort?.abort(); return update; });
  ipcMain.handle('update:install', () => installUpdate());

  // The setup window has finished: open the editor, then close setup.
  ipcMain.handle('setup:finish', () => {
    saveState({ settings: { ...getSettings(), setupDone: true } });
    if (!win) startMain();
    if (setupWin && !setupWin.isDestroyed()) setupWin.close();
    return true;
  });
}

// ---------- window ----------

const windowChrome = () => ({
  backgroundColor: TITLEBAR[getSettings().theme]?.color || '#0d0e10',
  icon: path.join(__dirname, 'assets', 'icon-256.png'),
  // macOS draws its own window buttons on the left; Windows needs the overlay on the right.
  titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
  ...(process.platform === 'darwin' ? {} : { titleBarOverlay: TITLEBAR[getSettings().theme] || TITLEBAR.dark }),
  show: false,
  webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
});

// First run: a small window of its own that checks the computer and asks how to run models.
// The editor only opens once this is finished.
function createSetupWindow() {
  setupWin = new BrowserWindow({ width: 1120, height: 720, minWidth: 720, minHeight: 560, center: true, ...windowChrome() });
  setupWin.once('ready-to-show', () => setupWin.show());
  setupWin.on('closed', () => { setupWin = null; });
  setupWin.webContents.on('will-navigate', (e) => e.preventDefault());
  setupWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  setupWin.loadFile(path.join(__dirname, 'renderer', 'setup.html'));
  if (process.env.SPARK_SELFTEST) runSelfTest(setupWin);
}

// One run at a time; everyone who asks waits for the same one.
let agentsJob = null;
function installMissingAgents() {
  if (!agentsJob) agentsJob = acp.installMissing((e) => toWindow('agents:progress', e)).finally(() => { agentsJob = null; });
  return agentsJob;
}

// Open the editor and start the local models.
function startMain() {
  createWindow();
  // Normally the installer has already fetched the agents. If any are missing (installed offline, or
  // on a system whose installer cannot run that step), fetch them quietly now.
  if (acp.missingAgents().length) setTimeout(() => installMissingAgents().catch(() => {}), 4000);
  servers.ensureAll().then(() => servers.watch());
}

function createWindow() {
  const b = { ...(loadState().bounds || {}) };
  // A position saved on a monitor that is no longer attached would open the window out of sight.
  try {
    const { screen } = require('electron');
    const onScreen = Number.isFinite(b.x) && Number.isFinite(b.y) && screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return b.x + 120 > a.x && b.x < a.x + a.width - 120 && b.y >= a.y - 10 && b.y < a.y + a.height - 80;
    });
    if (!onScreen) { delete b.x; delete b.y; }
  } catch { delete b.x; delete b.y; }
  win = new BrowserWindow({
    width: b.width || 1440,
    height: b.height || 900,
    x: b.x,
    y: b.y,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: TITLEBAR[getSettings().theme]?.color || '#0d0e10',
    icon: path.join(__dirname, 'assets', 'icon-256.png'),
    // macOS draws its own window buttons on the left; Windows needs the overlay on the right.
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    ...(process.platform === 'darwin' ? {} : { titleBarOverlay: TITLEBAR[getSettings().theme] || TITLEBAR.dark }),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  if (b.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.on('focus', () => win.flashFrame(false));
  // Closing asks the window first, so unsaved work is saved or the user is asked about it.
  let closeAllowed = false;
  let closeTimer = null;
  win.on('close', (e) => {
    if (process.env.SPARK_SELFTEST) return;
    saveState({ bounds: { ...win.getNormalBounds(), maximized: win.isMaximized() } });
    if (closeAllowed || win.webContents.isDestroyed() || win.webContents.isCrashed()) return;
    e.preventDefault();
    win.webContents.send('app:closing');
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => { closeAllowed = true; if (!win.isDestroyed()) win.close(); }, 8000); // a window that cannot answer still closes
  });
  ipcMain.removeAllListeners('app:closeAnswer');
  ipcMain.on('app:closeAnswer', (_e, ok) => {
    clearTimeout(closeTimer);
    if (!ok) return;
    closeAllowed = true;
    if (win && !win.isDestroyed()) win.close();
  });
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
  });
  // Never navigate away from the app or open new windows.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  if (process.env.SPARK_SELFTEST && !selfTested) runSelfTest(win);
}

// Developer check: load the UI, capture a screenshot and the console, then quit.
let selfTested = false;
function runSelfTest(target) {
  selfTested = true;
  const outDir = process.env.SPARK_SELFTEST;
  const log = [];
  target.webContents.on('console-message', (e) => log.push(`[${e.level}] ${e.message} (${e.sourceId}:${e.lineNumber})`));
  target.webContents.once('did-finish-load', async () => {
    try {
      await new Promise((r) => setTimeout(r, Number(process.env.SPARK_SELFTEST_DELAY || 3500)));
      if (process.env.SPARK_SELFTEST_JS) {
        const res = await target.webContents.executeJavaScript(process.env.SPARK_SELFTEST_JS);
        log.push(`[js result] ${JSON.stringify(res)}`);
        await new Promise((r) => setTimeout(r, Number(process.env.SPARK_SELFTEST_WAIT || 2500)));
      }
      // A test that finishes setup ends up in the editor window: capture whichever is open.
      const shown = target.isDestroyed() ? win : target;
      const img = await shown.webContents.capturePage();
      fs.writeFileSync(path.join(outDir, 'shot.png'), img.toPNG());
    } catch (err) {
      log.push(`[selftest error] ${err.stack || err}`);
    }
    fs.writeFileSync(path.join(outDir, 'console.log'), log.join('\n'));
    app.quit();
  });
}

// ---------- startup ----------

if (process.env.SPARK_USER_DATA) app.setPath('userData', process.env.SPARK_USER_DATA);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const w = win || setupWin;
    if (!w) return;
    if (w.isMinimized()) w.restore();
    w.focus();
  });

  // Problems in the background must never take the whole app down or leave it half started.
  process.on('uncaughtException', (err) => { try { fs.appendFileSync(userDir('errors.log'), `${new Date().toISOString()} ${err && err.stack ? err.stack : err}\n`); } catch { /* nowhere to write */ } });
  process.on('unhandledRejection', (err) => { try { fs.appendFileSync(userDir('errors.log'), `${new Date().toISOString()} (promise) ${err && err.stack ? err.stack : err}\n`); } catch { /* nowhere to write */ } });

  app.whenReady().then(async () => {
   try {
    if (process.platform === 'darwin') {
      // On macOS the Edit menu is what makes Cmd+C, Cmd+V, Cmd+A and Cmd+Z work in every text field.
      // File and View run the same actions as the menus in the window on Windows and Linux.
      const item = (label, id, accelerator) => ({ label, accelerator, click: () => toWindow('menu', id) });
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { role: 'appMenu' },
        { label: 'File', submenu: [
          item('New File…', 'newFile'), item('New Folder…', 'newFolder'), item('New Project…', 'newProject'), item('Open Folder…', 'openFolder', 'Cmd+O'),
          { type: 'separator' },
          item('Save', 'save', 'Cmd+S'), item('Save All', 'saveAll', 'Alt+Cmd+S'),
          { type: 'separator' },
          item('Revert File', 'revert'), item('Revert File to Last Commit', 'revertCommit'),
          { type: 'separator' },
          item('Close Tab', 'closeTab', 'Cmd+W'), item('Close Project', 'closeProject', 'Shift+Cmd+W'),
        ] },
        { role: 'editMenu' },
        { label: 'View', submenu: [
          item('Command Palette', 'commands', 'Shift+Cmd+P'), item('Go to File', 'goToFile', 'Cmd+P'), item('Search Project', 'searchProject', 'Shift+Cmd+F'),
          { type: 'separator' },
          item('Files', 'toggleFiles', 'Cmd+B'), item('Source Control', 'sourceControl'), item('Terminal', 'terminal', 'Cmd+`'), item('Problems', 'problems'),
          { type: 'separator' },
          item('Settings', 'settings', 'Cmd+,'),
        ] },
        { role: 'windowMenu' },
      ]));
      // The terminal helper must be runnable; some downloads of it arrive without that permission.
      try {
        const base = path.join(__dirname, 'node_modules', 'node-pty', 'prebuilds');
        for (const d of fs.readdirSync(base)) { const h = path.join(base, d, 'spawn-helper'); if (fs.existsSync(h)) fs.chmodSync(h, 0o755); }
      } catch { /* not present in this build */ }
    } else Menu.setApplicationMenu(null);
    app.setAppUserModelId('local.spark.ide');
    // Work out how much GPU memory this machine has, and choose a model set that fits it.
    try { hardware = await detectGpuMemory(); } catch { /* keep the default */ }
    if (process.env.SPARK_FAKE_GPU_GB) hardware = { gb: Number(process.env.SPARK_FAKE_GPU_GB), source: 'test value' };
    // First ever start on this computer: remember that setup has not been done yet.
    if (!fs.existsSync(userDir('state.json'))) saveState({ settings: { ...DEFAULT_SETTINGS, setupDone: false } });
    secrets = new Secrets(userDir('keys.json'));
    configureAgent({ contextTokens: LOCAL_CONTEXT_TOKENS, orchestratorUrl: `http://127.0.0.1:${TIERS.large.orchestratorPort}` });
    servers = new ModelServers({
      models: serverModels(),
      // Packaged: llama.cpp ships inside the app. Development: use the copy in the user folder.
      llamaDir: process.env.SPARK_LLAMA_DIR || (app.isPackaged ? path.join(process.resourcesPath, 'llama') : path.join(os.homedir(), 'llama.cpp')),
      modelsDir: userDir('models'),
      extraModelDirs: [path.join(os.homedir(), 'models')],
      logDir: userDir('logs'),
      emit: (snapshot) => toWindow('servers:status', snapshot),
    });
    const start = process.env.SPARK_ROOT || loadState().root;
    // With no folder chosen yet, work out of TGTHR's own projects folder so the editor is usable straight away.
    setRoot(start && fs.existsSync(start) ? start : defaultProjectDir());
    setTimeout(() => refreshProjects(), 1500); // after the window is up; nothing waits for it
    acp.configure({ agentsDir: userDir('agents'), runtime: process.execPath, npmCli: path.join(__dirname, 'node_modules', 'npm', 'bin', 'npm-cli.js') });
    acp.setPrefs(loadState().agentPrefs);
    acp.removeRetired();
    try { if (!acp.missingAgents().length || fs.existsSync(acp.launcherDir())) acp.writeLaunchers(); } catch { /* rewritten on the next install */ } // keep the launchers pointing at this copy of TGTHR
    registerIpc();
    usePersonsPath();
    if (getSettings().setupDone) startMain(); else createSetupWindow();
    sensors = new Sensors((snapshot) => toWindow('sensors', snapshot));
    sensors.start();
    checkForUpdate();
    setInterval(() => checkForUpdate(), 6 * 60 * 60 * 1000).unref(); // look again a few times a day
   } catch (err) {
      // Nothing can be shown in a window that never opened: say what happened and quit cleanly, so
      // the next start is not blocked by a hidden copy still running.
      try { fs.appendFileSync(userDir('errors.log'), `${new Date().toISOString()} (startup) ${err && err.stack ? err.stack : err}\n`); } catch { /* nowhere to write */ }
      try { dialog.showErrorBox('TGTHR could not start', `${err && err.message ? err.message : err}\n\nDetails were saved to errors.log in TGTHR's data folder.`); } catch { /* no display */ }
      app.exit(1);
   }
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    try { agent?.stop(); } catch { /* nothing running */ }
    saveSessionNow();
    killTerm();
    servers?.stopAll();
    acp.disposeAll();
    acp.cancelSignIn();
    for (const c of runningChecks) killTree(c);
    updateAbort?.abort();
    sensors?.stop();
  });
}
