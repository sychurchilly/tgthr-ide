'use strict';
/* global showMenu, uiConfirm, cleanModelName, $, api, el, notice, cleanError, hasFolder, saveUi, updateMeter, openSettings, closeSettings, field, mirrorOf */

// Cloud models: connecting providers, choosing between local and cloud, the first-run setup,
// the always-visible cloud marker, and exact usage figures.

let cloudInfo = null;   // what the main process knows: hardware, providers, settings
let chatMode = 'local'; // 'local' or 'cloud' for this project (only a real choice on capable machines)
const modelCache = {};  // provider id -> model list, for this run

const gbOf = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;
const activeProvider = () => (cloudInfo ? cloudInfo.providers.find((p) => p.active) : null);
let agents = [];        // installed agents (Claude Code, Codex, Gemini CLI...) and whether each is on this computer
const agentOf = (mode) => (typeof mode === 'string' && mode.startsWith('agent:') ? agents.find((a) => a.id === mode.slice(6) && a.installed) || null : null);
const effectiveMode = () => (agentOf(chatMode) ? chatMode : (cloudInfo && cloudInfo.localReady && chatMode !== 'cloud' ? 'local' : 'cloud'));
async function refreshAgents() { try { agents = await api.acpList(); } catch { /* keep what we have */ } return agents; }

async function refreshCloudInfo() {
  try { cloudInfo = await api.settingsGet(); } catch { /* keep the last known state */ }
  return cloudInfo;
}

// ---------- which models answer: the switch and the cloud marker ----------

function syncMode() {
  if (!cloudInfo || !$('mode')) return; // the setup window has no chat panel
  const sel = $('mode');
  sel.hidden = true; // kept for saved state; the model button below is what people use
  sel.value = effectiveMode();
  const viaAgent = agentOf(effectiveMode());
  const cloud = effectiveMode() === 'cloud';
  document.body.classList.toggle('mode-cloud', cloud || !!viaAgent); // the Classifier only applies to the local models
  const badge = $('cloud-badge');
  const p = activeProvider();
  const ready = !!(p && p.model);
  badge.hidden = true;
  drawModelChip(cloud, p, ready);
  if (viaAgent) {
    const chip = $('model-chip');
    chip.textContent = viaAgent.name;
    chip.classList.add('cloud');
    chip.classList.remove('warn');
    chip.title = `${viaAgent.name} runs with your own ${viaAgent.maker} account. Your messages, and the code it reads, go to ${viaAgent.sendsTo}. Click to switch.`;
  }
  badge.textContent = ready ? `Cloud · ${p.name} · ${p.model}` : 'Cloud · not connected (click to set up)';
  badge.classList.toggle('warn', !ready);
  badge.title = ready
    ? `Your messages, and the parts of your code the assistant reads, are sent to ${p.name}. Click to change provider or model.`
    : 'No cloud provider is connected. Click to connect one.';
  const empty = document.querySelector('#chat-empty .muted');
  if (empty) {
    empty.textContent = viaAgent
      ? `${viaAgent.name} reads your message and does the work with your own ${viaAgent.maker} account. You watch the edits being written into your project, and can undo any of them.`
      : cloud
      ? 'A cloud model reads your message and does the work. You watch the edits being written into your project, and can undo any of them.'
      : 'The classifier turns your message into a clear prompt, and the coder carries it out. You watch the edits being written into your project, and can undo any of them.';
  }
  if (!cloud) $('spend').hidden = true;
}

// The model in use, shown in the message box. Click it to switch between the local sets and
// any connected cloud model.
// Display names the provider gave for models picked here, kept between sessions.
let givenNames = {};
try { givenNames = JSON.parse(localStorage.getItem('spark.modelNames') || '{}') || {}; } catch { givenNames = {}; }
function rememberModelName(providerId, id, name) {
  if (!name || name === id) return;
  givenNames[`${providerId}:${id}`] = name;
  try { localStorage.setItem('spark.modelNames', JSON.stringify(givenNames)); } catch { /* kept for this session only */ }
}
const modelLabel = (p) => cleanModelName(p.model, givenNames[`${p.id}:${p.model}`]);

function drawModelChip(cloud, p, ready) {
  const chip = $('model-chip');
  chip.hidden = false;
  const set = cloudInfo.localSets.find((s) => s.id === cloudInfo.localSet);
  chip.textContent = cloud ? (ready ? modelLabel(p) : 'Choose a model') : (set ? set.name : 'Local');
  chip.classList.toggle('cloud', cloud && ready);
  chip.classList.toggle('warn', cloud && !ready);
  chip.title = cloud
    ? (ready ? `Cloud model from ${p.name}. Your messages, and the parts of your code the assistant reads, are sent to ${p.name}. Click to switch.` : 'No model is connected. Click to choose one.')
    : `${set ? `${set.name}: ${set.coderName} with the Classifier. ` : ''}Runs on this computer; nothing is sent anywhere. Click to switch.`;
}

// Switch to a local set. If it is not on this computer yet, ask before downloading it.
async function useLocalSet(s) {
  try {
    if (!s.installed) {
      const ok = await uiConfirm({
        title: `Download ${s.name}?`,
        body: [`${s.coderName} with the Classifier: ${gbOf(s.downloadBytes)}, downloaded once.`, 'It carries on in the background and picks up where it left off if interrupted. Progress shows at the top of the Assistant panel.'],
        ok: `Download ${gbOf(s.downloadBytes)}`,
        cancel: 'Not now',
      });
      if (!ok) return false;
    }
    if (!cloudInfo.settings.localModels || cloudInfo.localSet !== s.id) {
      cloudInfo = await api.settingsSet({ localModels: true, localSet: s.id });
      if (s.installed) notice(`Switching to ${s.name}. The models take a moment to load; the dots in the bottom bar turn green when they are ready.`);
    }
    if (!s.installed) setTimeout(() => api.serversDownload().catch(() => {}), 2500); // once the model list has been swapped in
    rememberAgentMode('');
    chatMode = 'local';
    syncMode();
    saveUi();
    return true;
  } catch (e) { notice(cleanError(e), 'error'); return false; }
}

async function useCloudProvider(p) {
  try {
    if (!p.active) cloudInfo = await api.settingsSet({ provider: p.id });
    rememberAgentMode('');
    chatMode = 'cloud';
    syncMode();
    saveUi();
  } catch (e) { notice(cleanError(e), 'error'); }
}

// ---------- Settings > Accounts: link the coding agents you already pay for ----------
const accountState = {}; // agent id -> last known status
let accountsWatched = false;

// Run a command in Spark's own terminal, where the tool's sign-in or install takes place.
async function runInTerminal(command) {
  closeSettings();
  await window.__ui.toggleTerminal(true);
  setTimeout(() => api.termInput(`${command}\r`), 900);
}

function renderAccounts(box) {
  box.append(el('div', 'shint sintro', 'Use the plans you already have. Each agent signs in on its maker\'s own page; Spark starts it and never sees or stores your login.'));
  const list = el('div', 'acct-list');
  box.append(list);
  const draw = () => {
    list.textContent = '';
    for (const a of agents) {
      const st = accountState[a.id] || {};
      const row = el('div', 'acct');
      const text = el('div', 'acct-text');
      const head = el('div', 'acct-head');
      const state = st.installing ? [st.working || 'Installing…', '']
        : !a.installed ? ['Not installed', '']
        : st.checking ? ['Checking…', '']
          : st.working ? [st.working, '']
            : st.signedIn ? ['● Signed in', 'ok']
              : st.signedIn === false ? ['Not signed in', ''] : ['', ''];
      head.append(el('span', 'acct-name', a.name), el('span', `acct-state ${state[1]}`, state[0]));
      text.append(head, el('div', 'shint', st.problem ? st.problem : `${a.maker} account`));
      const actions = el('div', 'acct-actions');
      const btn = (label, cls, fn) => { const b = el('button', cls, label); b.onclick = () => fn().catch((e) => { accountState[a.id] = { ...(accountState[a.id] || {}), working: '', problem: cleanError(e) }; draw(); }); actions.append(b); return b; };
      if (!a.installed && st.installing) {
        // progress is shown in the status text
      } else if (!a.installed) {
        btn(`Install · ${a.approxMB} MB`, 'primary', async () => {
          accountState[a.id] = { installing: true, working: 'Installing…' };
          draw();
          const r = await api.acpInstall(a.id);
          agents = r.agents;
          delete accountState[a.id];
          draw();
          const now = agents.find((x) => x.id === a.id);
          if (now) check(now, true);
        });
      } else if (st.signedIn) {
        btn('Use', 'ghost', async () => { closeSettings(); await useAgent(a); });
        btn('Check again', 'ghost', () => check(a, true));
      } else if (!st.checking && !st.working) {
        btn('Sign in', 'primary', async () => {
          accountState[a.id] = { ...st, working: `Waiting for you to sign in on ${a.maker}'s page…`, problem: '' };
          draw();
          const r = await api.acpSignIn(a.id);
          if (r && r.terminal) {
            accountState[a.id] = { signedIn: false, problem: '' };
            await runInTerminal(r.terminal);
            notice(`${a.name} is signing in from the terminal. Follow its steps, then open Settings > Accounts to confirm.`);
            return;
          }
          accountState[a.id] = { signedIn: true };
          draw();
        });
        btn('Check again', 'ghost', () => check(a, true));
      }
      row.append(text, actions);
      list.append(row);
    }
  };
  const check = async (a, force) => {
    if (!a.installed || (accountState[a.id] && accountState[a.id].checking)) return;
    if (!force && accountState[a.id] && accountState[a.id].signedIn !== undefined) return;
    accountState[a.id] = { checking: true };
    draw();
    try { accountState[a.id] = await api.acpStatus(a.id); } catch (e) { accountState[a.id] = { signedIn: false, problem: cleanError(e) }; }
    if (list.isConnected) draw();
  };
  if (!accountsWatched) {
    accountsWatched = true;
    api.onAcpProgress((p) => {
      const st = accountState[p.id];
      if (!st || !st.installing) return;
      st.working = `Installing… ${Math.round(p.bytes / 1e6)} MB`;
      const live = document.querySelector('.acct-list');
      if (live && live.redraw) live.redraw();
    });
  }
  list.redraw = draw;
  refreshAgents().then(() => { draw(); for (const a of agents) check(a, false); });
  draw();
}

function rememberAgentMode(mode) { try { if (mode) localStorage.setItem('spark.agentMode', mode); else localStorage.removeItem('spark.agentMode'); } catch { /* not remembered */ } }

// Use an installed agent. The first time, say plainly where messages and code go.
async function useAgent(a) {
  if (!a.installed) {
    return openSettings('accounts'); // installing and signing in happen there
  }
  let seen = {};
  try { seen = JSON.parse(localStorage.getItem('spark.agentsSeen') || '{}') || {}; } catch { seen = {}; }
  if (!seen[a.id]) {
    const ok = await uiConfirm({
      title: `Use ${a.name}?`,
      body: [
        `${a.name} runs on this computer with your own ${a.maker} account and does the work with its own tools. Your messages, and the code it reads, go to ${a.sendsTo}; their terms and your plan's limits apply.`,
        'Spark starts the program you installed and shows what it does. It never sees or stores your login. The Classifier and Spark\'s own plan are not used with an installed agent.',
      ],
      ok: 'Continue',
      cancel: 'Not now',
    });
    if (!ok) return;
    seen[a.id] = true;
    try { localStorage.setItem('spark.agentsSeen', JSON.stringify(seen)); } catch { /* asked again next time */ }
  }
  chatMode = `agent:${a.id}`;
  rememberAgentMode(chatMode);
  syncMode();
}

function closeModelMenu() { const m = document.getElementById('model-menu'); if (m) m.remove(); }

async function openModelMenu(ev) {
  ev.stopPropagation();
  if (document.getElementById('model-menu')) return closeModelMenu();
  if (!cloudInfo) return;
  await refreshAgents();
  if (document.getElementById('model-menu')) return;
  const agentNow = agentOf(effectiveMode());
  const cloudNow = effectiveMode() === 'cloud';
  const menu = el('div');
  menu.id = 'model-menu';
  const row = (title, detail, on, run) => {
    const b = el('button', `mm-row${on ? ' on' : ''}`);
    b.append(el('i', 'mm-dot'), el('span', 'mm-title', title), el('span', 'mm-detail', detail));
    b.onclick = () => { closeModelMenu(); run(); };
    menu.append(b);
  };
  const locals = cloudInfo.localSets.filter((s) => s.fits).reverse();
  if (locals.length) menu.append(el('div', 'mm-head', 'On this computer'));
  for (const s of locals) row(s.name, s.installed ? s.coderName : `${s.coderName} · ${gbOf(s.downloadBytes)} download`, !cloudNow && !agentNow && cloudInfo.localSet === s.id, () => useLocalSet(s));
  const connected = cloudInfo.providers.filter((p) => p.model && (p.hasKey || p.keyOptional));
  if (connected.length) menu.append(el('div', 'mm-head', 'Cloud'));
  for (const p of connected) row(modelLabel(p), p.name, cloudNow && p.active, () => useCloudProvider(p));
  if (agents.length) menu.append(el('div', 'mm-head', 'Installed agents'));
  for (const a of agents) row(a.name, a.installed ? `${a.maker} · your account` : 'Not set up', !!agentNow && agentNow.id === a.id, () => useAgent(a));
  const more = el('button', 'mm-row mm-more');
  more.append(el('span', 'mm-title', connected.length ? 'Manage models' : 'Connect a cloud model'));
  more.onclick = () => { closeModelMenu(); openSettings(connected.length && cloudInfo.canRunLocal ? 'local' : 'cloud'); };
  const acct = el('button', 'mm-row mm-more');
  acct.append(el('span', 'mm-title', 'Sign in to an agent'));
  acct.onclick = () => { closeModelMenu(); openSettings('accounts'); };

  menu.append(more);
  menu.append(acct);
  document.body.append(menu);
  // Sits just above the button, kept inside the window.
  const r = $('model-chip').getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(r.left - 8, window.innerWidth - m.width - 8))}px`;
  menu.style.top = `${Math.max(8, r.top - m.height - 6)}px`;
  const away = (e) => { if (!(e.target instanceof Element && e.target.closest('#model-menu, #model-chip'))) { closeModelMenu(); window.removeEventListener('mousedown', away, true); } };
  window.addEventListener('mousedown', away, true);
  window.addEventListener('keydown', function esc(e) { if (e.key === 'Escape') { closeModelMenu(); window.removeEventListener('keydown', esc, true); } }, true);
}

// Asked once before the first cloud request, and whenever nothing is connected.
async function cloudGate() {
  if (effectiveMode() !== 'cloud') return true;
  const p = activeProvider();
  if (!p || !p.model) {
    notice('No cloud model is connected yet. Connect a provider and choose a model in Settings.');
    openSettings('cloud');
    return false;
  }
  if (!cloudInfo.settings.cloudNoticeSeen) {
    const ok = await uiConfirm({ title: 'Use a cloud model?', body: [`Your messages, and the parts of your code the assistant reads, will be sent to ${p.name}.`, 'Their terms and pricing apply, and your account there is charged for what you use.'], ok: 'Continue', cancel: 'Not now' });
    if (!ok) return false;
    cloudInfo = await api.settingsSet({ cloudNoticeSeen: true });
  }
  return true;
}

// ---------- usage: exact tokens, and cost only when the provider reports it ----------

const fmt = (n) => Math.round(n || 0).toLocaleString();

function updateSpend(total) {
  const box = $('spend');
  if (!total || !total.requests || effectiveMode() !== 'cloud') { box.hidden = true; return; }
  box.hidden = false;
  const p = activeProvider();
  const allCosted = total.costRequests === total.requests;
  box.textContent = `${fmt(total.input)} in · ${fmt(total.output)} out${allCosted ? ` · $${total.cost.toFixed(4)}` : ''}`;
  box.title = [
    `This chat so far: ${fmt(total.requests)} request${total.requests === 1 ? '' : 's'}.`,
    `Tokens read: ${fmt(total.input)}${total.cacheRead ? ` (of which ${fmt(total.cacheRead)} were cached)` : ''}. Tokens written: ${fmt(total.output)}.`,
    'These token counts are the figures the provider returned.',
    allCosted
      ? `Cost: $${total.cost.toFixed(4)}, as reported by the provider for each request.`
      : `${p ? p.name : 'This provider'} does not report what each request cost, so no cost is shown. Check your account on their site for charges.`,
  ].join('\n');
}

// ---------- provider cards (used in Settings and in the first-run setup) ----------

function fillModels(select, p, list) {
  select.textContent = '';
  const blank = el('option', null, list.length ? 'Choose a model…' : 'No models found');
  blank.value = '';
  select.append(blank);
  for (const m of list) {
    const o = el('option', null, cleanModelName(m.id, m.name));
    o.title = m.id;
    o.value = m.id;
    select.append(o);
  }
  select.value = list.some((m) => m.id === p.model) ? p.model : '';
}

function providerCard(p, rerender) {
  const card = el('div', `pcard${p.active ? ' active' : ''}`);
  const msg = el('div', 'pmsg');
  const say = (text, bad) => { msg.textContent = text || ''; msg.classList.toggle('bad', !!bad); };
  const run = async (fn) => { try { await fn(); } catch (e) { say(cleanError(e), true); } };

  const head = el('label', 'phead');
  const use = el('input');
  use.type = 'radio'; use.name = 'cloud-provider'; use.checked = p.active;
  use.onchange = () => run(async () => { cloudInfo = await api.settingsSet({ provider: p.id }); rerender(); syncMode(); });
  head.append(use, el('span', 'pname', p.name), el('span', `pstate${p.hasKey ? ' ok' : ''}`, p.hasKey ? '● Connected' : p.keyOptional ? 'Key optional' : 'Not connected'));
  const left = el('div', 'pleft');
  const right = el('div', 'pright');
  left.append(head, el('div', 'shint', p.note));
  card.append(left, right);

  if (p.id === 'custom') {
    const addr = el('input');
    addr.type = 'text'; addr.spellcheck = false; addr.placeholder = 'https://example.com/v1';
    addr.value = cloudInfo.settings.customBaseUrl || '';
    addr.onchange = () => run(async () => { cloudInfo = await api.settingsSet({ customBaseUrl: addr.value }); delete modelCache.custom; rerender(); });
    const row = el('div', 'prow');
    row.append(addr);
    right.append(row);
  }

  const keyRow = el('div', 'prow');
  const key = el('input');
  key.type = 'password'; key.autocomplete = 'off'; key.spellcheck = false;
  key.placeholder = p.hasKey ? 'Key saved. Paste to replace' : p.keyOptional ? 'Key (optional)' : 'Paste API key';
  const save = el('button', 'ghost', 'Save');
  save.onclick = () => run(async () => {
    if (!key.value.trim()) return say('Paste a key first.', true);
    const r = await api.cloudSetKey(p.id, key.value);
    key.value = '';
    cloudInfo = r.info;
    delete modelCache[p.id];
    if (!cloudInfo.settings.provider) cloudInfo = await api.settingsSet({ provider: p.id });
    rerender();
    syncMode();
    if (!r.saved) notice('This computer has no secure storage for keys, so the key is kept only until you close Spark.');
  });
  key.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save.click(); } });
  keyRow.append(key, save);
  right.append(keyRow);

  const links = el('div', 'prow plinks');
  if (p.signIn) {
    const b = el('button', 'primary', p.hasKey ? 'Sign in again' : 'Sign in');
    b.title = `Opens ${p.name} in your browser. After you approve, Spark is connected: no key to copy.`;
    b.onclick = () => run(async () => {
      b.disabled = true;
      say('Waiting for you to approve in your browser…');
      try {
        const r = await api.cloudSignIn(p.id);
        cloudInfo = r.info;
        delete modelCache[p.id];
        if (!cloudInfo.settings.provider) cloudInfo = await api.settingsSet({ provider: p.id });
        rerender();
        syncMode();
      } finally { b.disabled = false; }
    });
    links.append(b);
  }
  if (p.keyUrl) {
    const b = el('button', 'ghost', 'Get a key');
    b.title = `Opens ${p.keyUrl} in your browser`;
    b.onclick = () => run(() => api.openExternal(p.keyUrl));
    links.append(b);
  }
  if (p.hasKey) {
    const b = el('button', 'ghost', 'Remove key');
    b.onclick = () => run(async () => {
      if (!(await uiConfirm({ title: `Remove the ${p.name} key?`, body: 'The saved key is deleted from this computer. You can add it again later.', ok: 'Remove', danger: true }))) return;
      cloudInfo = await api.cloudRemoveKey(p.id);
      delete modelCache[p.id];
      rerender();
      syncMode();
    });
    links.append(b);
  }
  if (links.childElementCount) right.append(links);

  if (p.hasKey || (p.keyOptional && (p.id !== 'custom' || cloudInfo.settings.customBaseUrl))) {
    const row = el('div', 'prow');
    const select = el('select');
    const reload = el('button', 'ghost', 'Refresh');
    reload.title = 'Fetch the current list of models from the provider';
    const load = (force) => run(async () => {
      if (force) delete modelCache[p.id];
      if (!modelCache[p.id]) {
        say('Loading models…');
        modelCache[p.id] = await api.cloudModels(p.id);
        say('');
      }
      fillModels(select, p, modelCache[p.id]);
      // Claude: start on the recommended model rather than an empty choice.
      if (!p.model && p.id === 'anthropic' && modelCache[p.id].some((m) => m.id === 'claude-opus-5-5')) {
        select.value = 'claude-opus-5-5';
        select.onchange();
      }
    });
    select.onchange = () => run(async () => {
      if (!select.value) return;
      cloudInfo = await api.cloudSetModel(p.id, select.value);
      p.model = select.value;
      rememberModelName(p.id, select.value, ((modelCache[p.id] || []).find((x) => x.id === select.value) || {}).name);
      syncMode();
    });
    reload.onclick = () => load(true);
    fillModels(select, p, modelCache[p.id] || (p.model ? [{ id: p.model, name: p.model }] : []));
    row.append(select, reload);
    right.append(row);
    load(false);
  }
  card.append(msg);
  return card;
}

function renderProviders(container) {
  const draw = () => {
    container.textContent = '';
    if (!cloudInfo.secureStorage) container.append(el('div', 'shint bad', 'This computer has no secure storage for keys. Keys you enter are kept only until you close Spark.'));
    for (const p of cloudInfo.providers) container.append(providerCard(p, draw));
  };
  draw();
}

// The "Local models" page of Settings.
function renderLocalSettings(box) {
  const hw = `This computer has about ${cloudInfo.hardware.gb} GB of GPU memory (${cloudInfo.hardware.source}).`;
  if (cloudInfo.canRunLocal) {
    const c = el('input');
    c.type = 'checkbox'; c.checked = !!cloudInfo.settings.localModels;
    c.onchange = async () => {
      cloudInfo = await api.settingsSet({ localModels: c.checked, ...(c.checked ? { localAutocomplete: true } : {}) });
      syncMode();
      if (c.checked) notice('Local models turned on. If they are not downloaded yet, use the Download button at the top of the Assistant panel.');
    };
    box.append(field('Run AI models on this computer', hw, c));
    const pick = el('select');
    pick.hidden = true;
    for (const s of cloudInfo.localSets) {
      const o = el('option', null, `${s.name}: ${s.coderName}${s.fits ? (s.installed ? '' : ` (${gbOf(s.downloadBytes)} download)`) : ` (needs ${s.needsGB} GB)`}`);
      o.value = s.id;
      o.disabled = !s.fits;
      pick.append(o);
    }
    pick.value = cloudInfo.localSet || 'swift';
    pick.onchange = async () => {
      const chosen = cloudInfo.localSets.find((s) => s.id === pick.value);
      cloudInfo = await api.settingsSet({ localSet: pick.value });
      syncMode();
      notice(`Switched to the ${chosen.name} set. The models are being swapped${chosen.installed ? '' : `; use the Download button at the top of the Assistant panel to fetch it (${gbOf(chosen.downloadBytes)})`}.`);
    };
    box.append(pick);
    box.append(el('div', 'ssection', 'Model set'));
    const opts = el('div', 'woptions');
    for (const s of cloudInfo.localSets) {
      const row = el('button', `woption${(cloudInfo.localSet || 'swift') === s.id ? ' on' : ''}`);
      row.type = 'button';
      row.disabled = !s.fits;
      const text = el('div', 'woption-text');
      const hd = el('div', 'woption-head');
      hd.append(el('span', 'woption-title', s.name));
      text.append(hd, el('div', 'woption-desc', s.short || s.summary));
      text.append(el('div', 'woption-detail', `${s.coderName} + Classifier · ${!s.fits ? `needs ${s.needsGB} GB of GPU memory` : s.installed ? 'downloaded' : `${gbOf(s.downloadBytes)} download`}`));
      row.append(el('i', 'wradio'), text);
      row.onclick = async () => { if ((cloudInfo.localSet || 'swift') === s.id && cloudInfo.settings.localModels) return; if (await useLocalSet(s)) openSettings('local'); };
      opts.append(row);
    }
    box.append(opts);
  } else {
    box.append(el('div', 'shint', `${hw} The local model sets need ${cloudInfo.localNeedsGB} GB or more, so they are not available here; use a cloud provider below.`));
  }
  if (cloudInfo.canRunAutocomplete) {
    const c = el('input');
    c.type = 'checkbox'; c.checked = !!cloudInfo.settings.localAutocomplete;
    c.onchange = async () => { cloudInfo = await api.settingsSet({ localAutocomplete: c.checked }); };
    box.append(field('Local autocomplete', `A small model for suggestions as you type. Runs on this computer and never uses the cloud (${gbOf(cloudInfo.autocompleteBytes)} download).`, c));
  }
}

// The "Cloud providers" page of Settings.
function renderCloudSettings(box) {
  box.append(el('div', 'shint sintro', 'Connect one or more, then pick which to use. In cloud mode your messages and the code the assistant reads are sent to that provider, and your account there is charged.'));
  const list = el('div', 'plist');
  box.append(list);
  renderProviders(list);
}

// ---------- first-run setup ----------
let installWatched = false;

// Live download progress for the setup screen: one row per model, with a bar while it downloads.
let downloadBox = null;
let downloadsWatched = false;
function drawDownloads(snap) {
  if (!downloadBox || !downloadBox.isConnected || !snap) return;
  downloadBox.textContent = '';
  for (const m of Object.values(snap.models)) {
    const row = el('div', 'wprow');
    const pct = m.bytes ? Math.min(100, ((m.received || 0) / m.bytes) * 100) : 0;
    const state = m.state === 'downloading' ? `${Math.floor(pct)}% of ${gbOf(m.bytes)}`
      : m.state === 'missing' ? `Waiting · ${gbOf(m.bytes)}`
        : m.state === 'error' ? (m.message || 'Something went wrong.')
          : m.state === 'starting' ? 'Downloaded · loading into memory' : m.state === 'ready' ? 'Ready' : 'Downloaded';
    row.append(el('span', 'wpname', m.label), el('span', `wpstate${m.state === 'error' ? ' bad' : m.state === 'ready' ? ' good' : ''}`, state));
    const bar = el('div', 'wpbar');
    const fill = el('i');
    fill.style.width = `${m.state === 'downloading' ? pct : m.state === 'missing' || m.state === 'error' ? 0 : 100}%`;
    bar.append(fill);
    row.append(bar);
    downloadBox.append(row);
  }
}
function watchDownloads(container) {
  downloadBox = container;
  if (!downloadsWatched) { downloadsWatched = true; api.onServersStatus(drawDownloads); }
  api.serversGet().then(drawDownloads).catch(() => {});
}

function closeWizard() { $('wizard').hidden = true; }

function showWizard(step = 'check') {
  const box = $('wizard-box');
  box.textContent = '';
  box.className = '';
  const h = (text) => box.append(el('div', 'wtitle', text));
  const p = (text, cls) => box.append(el('p', cls || null, text));
  const actions = el('div', 'wactions');
  const button = (label, cls, fn) => { const b = el('button', cls, label); b.onclick = fn; actions.append(b); return b; };
  const inSetupWindow = !!window.SETUP_WINDOW;
  const finishLabel = inSetupWindow ? 'Open Spark' : 'Finish';
  const finish = async () => {
    cloudInfo = await api.settingsSet({ setupDone: true });
    if (inSetupWindow) return api.setupFinish(); // opens the editor and closes this window
    closeWizard();
    syncMode();
  };
  const hw = cloudInfo.hardware;

  if (step === 'agents') {
    // Optional last step: install the coding agents the user has plans for.
    box.classList.add('wsplit');
    const intro = el('div', 'wintro');
    intro.append(el('div', 'wtitle', 'Add your AI accounts'));
    intro.append(el('p', 'muted', 'If you pay for Claude, ChatGPT, Gemini, Kimi or Qwen, Spark can use that plan. Choose the ones you have and Spark installs their official coding agent for you.'));
    const found = el('div', 'wfound');
    found.append(el('div', 'wfound-label', 'Your login stays with them'));
    found.append(el('div', 'wfound-note', 'You sign in on each maker\'s own page after this. Spark never sees or stores it.'));
    intro.append(found);
    const side = el('div', 'wside');
    const options = el('div', 'woptions');
    const picks = new Map();
    const rowsOf = new Map();
    const install = el('button', 'primary', 'Install');
    const sync = () => {
      const chosen = agents.filter((a) => picks.get(a.id) && !a.installed);
      const mb = chosen.reduce((n, a) => n + a.approxMB, 0);
      install.textContent = chosen.length ? `Install ${chosen.length} · about ${mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb} MB`}` : finishLabel;
    };
    const drawAgents = () => {
      options.textContent = '';
      for (const a of agents) {
        const row = el('button', `woption check${picks.get(a.id) || a.installed ? ' on' : ''}`);
        row.type = 'button';
        row.disabled = a.installed;
        const text = el('div', 'woption-text');
        const head = el('div', 'woption-head');
        head.append(el('span', 'woption-title', a.name));
        const detail = el('div', 'woption-detail', a.installed ? 'ready' : `${a.maker} account · about ${a.approxMB} MB`);
        text.append(head, detail);
        row.append(el('i', 'wbox'), text);
        row.onclick = () => { picks.set(a.id, !picks.get(a.id)); row.classList.toggle('on', !!picks.get(a.id)); sync(); };
        rowsOf.set(a.id, { row, detail });
        options.append(row);
      }
      sync();
    };
    side.append(options);
    const skip = el('button', 'ghost', 'Skip');
    skip.onclick = finish;
    install.onclick = async () => {
      const chosen = agents.filter((a) => picks.get(a.id) && !a.installed);
      if (!chosen.length) return finish();
      install.disabled = true;
      skip.hidden = true;
      for (const r of rowsOf.values()) r.row.disabled = true;
      const failed = [];
      for (const a of chosen) {
        const r = rowsOf.get(a.id);
        r.detail.textContent = 'Installing…';
        try { const done = await api.acpInstall(a.id); agents = done.agents; r.detail.textContent = 'Installed'; }
        catch (e) { failed.push(a.name); r.detail.textContent = cleanError(e); r.row.classList.remove('on'); }
      }
      cloudInfo = await api.settingsSet({ showAccounts: true }); // the editor opens on Settings > Accounts to sign in
      install.disabled = false;
      install.textContent = finishLabel;
      install.onclick = finish;
      if (failed.length) notice(`${failed.join(', ')} could not be installed. You can try again later in Settings > Accounts.`);
    };
    if (!installWatched) {
      installWatched = true;
      api.onAcpProgress((p) => { const r = document.querySelector(`.woption[data-agent="${p.id}"] .woption-detail`); if (r) r.textContent = `Installing… ${Math.round(p.bytes / 1e6)} MB`; });
    }
    actions.append(skip, install);
    side.append(actions);
    box.append(intro, side);
    $('wizard').hidden = false;
    refreshAgents().then(() => { drawAgents(); for (const [id, r] of rowsOf) r.row.dataset.agent = id; });
    return;
  }
  if (step === 'check') {
    // Two columns: what this is and what the computer has on the left, the choices on the right.
    box.classList.add('wsplit');
    const intro = el('div', 'wintro');
    intro.append(el('div', 'wtitle', 'Set up Spark'));
    intro.append(el('p', 'muted', 'Run models on this computer, or connect a cloud provider. You can change this any time in Settings.'));
    const anyLocal = cloudInfo.localSets.some((s) => s.fits);
    const found = el('div', 'wfound');
    found.title = `How this was measured: ${hw.source}`;
    found.append(el('div', 'wfound-label', 'Detected on this computer'));
    const metric = el('div', 'wfound-metric');
    metric.append(el('span', 'wfound-num', `${hw.gb} GB`), el('span', 'muted', 'GPU memory'));
    found.append(metric);
    if (!anyLocal) found.append(el('div', 'wfound-note', `The local models need ${cloudInfo.localNeedsGB} GB or more, so this computer uses cloud models.`));
    intro.append(found);

    const side = el('div', 'wside');
    const options = el('div', 'woptions');
    let picked = cloudInfo.recommended;
    const rows = [];
    const cont = el('button', 'primary', 'Continue');
    const option = ({ id, title, desc, detail, disabled }) => {
      const row = el('button', 'woption');
      row.type = 'button';
      row.disabled = !!disabled;
      const text = el('div', 'woption-text');
      const head = el('div', 'woption-head');
      head.append(el('span', 'woption-title', title));
      if (cloudInfo.recommended === id) head.append(el('span', 'woption-rec', 'Recommended'));
      text.append(head, el('div', 'woption-desc', desc));
      if (detail) text.append(el('div', 'woption-detail', detail));
      row.append(el('i', 'wradio'), text);
      row.onclick = () => { picked = id; for (const r of rows) r.row.classList.toggle('on', r.id === id); };
      row.ondblclick = () => cont.click();
      rows.push({ id, row });
      options.append(row);
    };
    // Most capable first.
    for (const s of [...cloudInfo.localSets].reverse()) {
      const state = !s.fits ? `needs ${s.needsGB} GB of GPU memory` : s.installed ? 'already downloaded' : `${gbOf(s.downloadBytes)} download`;
      option({ id: s.id, title: s.name, desc: s.short || s.summary, detail: `${s.coderName} + Classifier · ${state}`, disabled: !s.fits });
    }
    option({ id: 'cloud', title: 'Cloud', desc: 'Anthropic, OpenAI, Google, OpenRouter or your own server. Your messages and code go to that provider, and they bill you.' });
    for (const r of rows) r.row.classList.toggle('on', r.id === picked);
    side.append(options);

    if (!anyLocal && cloudInfo.canRunAutocomplete) {
      const row = el('label', 'wopt');
      const c = el('input');
      c.type = 'checkbox'; c.id = 'wiz-ac';
      row.append(c, el('span', null, `Also install local autocomplete, ${gbOf(cloudInfo.autocompleteBytes)}`));
      side.append(row);
    }
    async function applyAc() {
      const c = document.getElementById('wiz-ac');
      if (c && c.checked) {
        cloudInfo = await api.settingsSet({ localAutocomplete: true });
        setTimeout(() => api.serversDownload(), 2500);
      }
    }
    const skip = el('button', 'ghost', 'Skip, just use the editor');
    skip.onclick = async () => { await applyAc(); await finish(); };
    cont.onclick = async () => {
      cont.disabled = true;
      try {
        if (picked === 'cloud') { await applyAc(); return showWizard('cloud'); }
        const s = cloudInfo.localSets.find((x) => x.id === picked);
        cloudInfo = await api.settingsSet({ localModels: true, localAutocomplete: true, localSet: s.id });
        if (s.installed) return showWizard('agents');
        setTimeout(() => api.serversDownload(), 2500); // once the model list has been swapped in
        showWizard('local');
      } finally { cont.disabled = false; }
    };
    actions.append(skip, cont);
    side.append(actions);
    box.append(intro, side);
    $('wizard').hidden = false;
    return;
  } else if (step === 'local') {
    h('Downloading the local models');
    p('This is a one-time download. It carries on in the background and picks up where it left off if interrupted, so you can open the editor while it runs. The assistant is ready when the dots in the bottom bar turn green.');
    const progress = el('div', 'wprogress');
    box.append(progress);
    watchDownloads(progress);
    p('You can also connect a cloud provider now, to use while the download runs or for harder tasks.', 'muted');
    button('Connect a cloud provider too', 'ghost', () => showWizard('cloud'));
    button('Continue', 'primary', () => showWizard('agents'));
  } else {
    box.classList.add('wsplit');
    const intro = el('div', 'wintro');
    intro.append(el('div', 'wtitle', 'Connect a cloud provider'));
    intro.append(el('p', 'muted', 'Pick a provider, paste a key, and choose a model. You can change this any time in Settings.'));
    const found = el('div', 'wfound');
    found.append(el('div', 'wfound-label', cloudInfo.secureStorage ? 'Keys stay on this computer' : 'No secure storage here'));
    found.append(el('div', 'wfound-note', cloudInfo.secureStorage ? 'Stored in this computer\'s secure storage and sent only to the provider you choose.' : 'Keys you enter are kept only until you close Spark.'));
    intro.append(found);
    const side = el('div', 'wside');
    const list = el('div', 'plist');
    side.append(list);
    renderProviders(list);
    button('Back', 'ghost', () => showWizard('check'));
    actions.append(el('span', 'spacer'));
    button('Continue', 'primary', () => showWizard('agents'));
    side.append(actions);
    box.append(intro, side);
    $('wizard').hidden = false;
    return;
  }
  box.append(actions);
  $('wizard').hidden = false;
}

// ---------- wiring ----------

async function initCloud() {
  await refreshCloudInfo();
  if (!cloudInfo) return;
  await refreshAgents();
  try { const m = localStorage.getItem('spark.agentMode'); if (m && agentOf(m)) chatMode = m; } catch { /* start on the usual model */ }

  $('mode').onchange = () => { if (agentOf(chatMode)) return; chatMode = $('mode').value === 'cloud' ? 'cloud' : 'local'; syncMode(); saveUi(); };
  $('cloud-badge').onclick = () => openSettings('cloud');
  $('model-chip').onclick = openModelMenu;
  syncMode();

  // The context meter also carries this chat's usage totals.
  const baseMeter = updateMeter;
  window.updateMeter = function meterAndSpend(info) { baseMeter(info); updateSpend(info && info.spend); };
  api.onAgentEvent((e) => { if (e.type === 'usage') updateSpend(e.total); });

  // Hide status-bar entries for local models that are not in use on this computer.
  const showLocalDots = async () => {
    let snap;
    try { snap = await api.serversGet(); } catch { return; }
    $('dot-orchestrator').parentElement.hidden = !snap.models.orchestrator;
    $('dot-coder').parentElement.hidden = !snap.models.coder;
    $('ac-toggle').hidden = !snap.models.autocomplete;
  };
  api.onServersStatus(() => { showLocalDots(); refreshCloudInfo().then(syncMode); });
  showLocalDots();

  // New version notice.
  const showUpdate = (u) => {
    const b = $('update-btn');
    if (!u) { b.hidden = true; return; }
    b.hidden = false;
    b.textContent = `Update available: ${u.version}`;
    b.title = 'See the new version and install it';
    b.onclick = () => openSettings('updates');
  };
  api.onUpdate(showUpdate);
  showUpdate(cloudInfo.update);

  if (!cloudInfo.settings.setupDone) showWizard();
  else if (cloudInfo.settings.showAccounts) { cloudInfo = await api.settingsSet({ showAccounts: false }); openSettings('accounts'); }
}

Object.assign(window.__ui, {
  showWizard, closeWizard, syncMode, effectiveMode, getCloud: () => cloudInfo, setChatMode: (m) => { chatMode = m; syncMode(); },
});
