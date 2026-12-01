'use strict';
/* global showMenu, uiConfirm, cleanModelName, signInQuietly, cancelSignIn, $, api, el, notice, cleanError, hasFolder, saveUi, updateMeter, openSettings, closeSettings, field, mirrorOf */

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
    const vs = accountState[viaAgent.id] || {};
    const using = planChoice(viaAgent).model;
    chip.textContent = vs.signedIn === false && linking !== viaAgent.id ? `${viaAgent.name} · sign in` : (using ? `${viaAgent.name} · ${using}` : viaAgent.name);
    chip.classList.add('cloud');
    chip.classList.toggle('warn', vs.signedIn === false && linking !== viaAgent.id);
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
  // A sign-in started from the menu shows on the button until it finishes.
  if (linking && !(viaAgent && viaAgent.id === linking)) {
    const la = agents.find((x) => x.id === linking);
    if (la) { const chip = $('model-chip'); chip.textContent = `Signing in to ${la.name}…`; chip.classList.remove('warn'); chip.title = 'Finish in your browser. Open Settings > Accounts to cancel.'; }
  }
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

// Run a command in TGTHR's own terminal, where the tool's sign-in or install takes place.
async function runInTerminal(command) {
  if (window.SETUP_WINDOW) { cloudInfo = await api.settingsSet({ pendingSignIn: command }); return 'later'; }
  closeSettings();
  await window.__ui.toggleTerminal(true);
  setTimeout(() => api.termInput(`${command}\r`), 900);
  return 'now';
}

// Sign in to an agent, wherever the button was pressed. Fetches the agent first if it is not here
// yet (normally the installer has done that), then runs its sign-in. Returns true once signed in.
let linking = ''; // the plan being signed in to right now ('' when none)
// Redraw whatever is on screen that shows a plan's status: the accounts list, the model button and the open menu.
function showAccounts() {
  const live = document.querySelector('.acct-list');
  if (live && live.redraw) live.redraw();
  if (typeof syncMode === 'function') syncMode();
  updateModelMenu();
}
async function linkAgent(a) {
  if (linking) {
    if (linking === a.id) return false;
    // Choosing another plan while one is still waiting on its sign-in page (a tab that was closed,
    // a wrong click) means "not that one": drop the first and carry on with this one.
    const first = agents.find((x) => x.id === linking);
    if (accountState[linking] && accountState[linking].installing) { notice(`${first ? first.name : 'The other plan'} is still being set up. Try again when it has finished.`); return false; }
    cancelLinking();
    for (let i = 0; i < 60 && linking; i++) await new Promise((r) => setTimeout(r, 100));
    if (linking) { notice('The other sign-in is still closing. Try again in a moment.'); return false; }
  }
  linking = a.id;
  const set = (st) => { accountState[a.id] = st; showAccounts(); };
  try {
    if (!a.installed) {
      set({ installing: true, working: `Getting ${a.name} ready…` });
      const r = await api.acpInstall(a.id);
      agents = r.agents;
      a = agents.find((x) => x.id === a.id) || a;
      set({ checking: true });
      set(await api.acpStatus(a.id)); // it may already be signed in on this computer
      if (accountState[a.id].signedIn) return true;
    }
    // Shown with a Cancel from the first moment, whichever way this plan signs in.
    set({ working: `Opening ${a.maker}'s sign-in page…`, signing: true, url: '', problem: '' });
    const r = await api.acpSignIn(a.id);
    let ok = true;
    let problem = '';
    if (r && r.terminal) {
      // This plan signs in with its own command. It runs out of sight and opens the maker's page.
      const out = await signInQuietly(a, (u) => set({ working: u.text, signing: true, url: u.url, problem: '' }));
      ok = out.ok;
      problem = out.problem;
    }
    set(ok ? { signedIn: true } : { signedIn: false, problem });
    if (ok) { try { set(await api.acpStatus(a.id)); } catch { /* the row still says Signed in */ } }
    return ok;
  } catch (e) {
    const cancelled = /stopped|cancel|disposed/i.test(String(e && e.message));
    set({ signedIn: false, problem: cancelled ? '' : cleanError(e) });
    return false;
  } finally {
    linking = '';
    showAccounts();
  }
}
// Cancel whichever kind of sign-in is running.
function cancelLinking() {
  cancelSignIn();
  api.acpSignInCancel().catch(() => {});
}

// Find out which agents are signed in, quietly, so the model menu can say Connected or Sign in.
let agentsChecked = false;
async function checkAgents(force = false) {
  if (agentsChecked && !force) return;
  agentsChecked = agents.every((a) => a.installed);
  await refreshAgents();
  for (const a of agents) {
    if (!a.installed || (accountState[a.id] && (accountState[a.id].checking || accountState[a.id].working))) continue;
    if (!force && accountState[a.id] && accountState[a.id].signedIn !== undefined) continue;
    try { accountState[a.id] = await api.acpStatus(a.id); } catch (e) { accountState[a.id] = { signedIn: false, problem: cleanError(e) }; }
    showAccounts();
  }
  // Nothing usable is selected, but a plan is signed in: use it rather than showing "Choose a model".
  if (!window.SETUP_WINDOW && cloudInfo && effectiveMode() === 'cloud' && !(activeProvider() && activeProvider().model)) {
    const ready = agents.find((a) => a.installed && accountState[a.id] && accountState[a.id].signedIn);
    if (ready) { chatMode = `agent:${ready.id}`; rememberAgentMode(chatMode); syncMode(); if (typeof saveUi === 'function') saveUi(); }
  }
}

function renderAccounts(box, bare = false) {
  if (!bare) box.append(el('div', 'shint sintro', 'Use the plans you already have. Sign in on each maker\'s own page; TGTHR never sees or stores your login.'));
  const list = el('div', 'acct-list');
  box.append(list);
  const draw = () => {
    list.textContent = '';
    for (const a of agents) {
      const st = accountState[a.id] || {};
      const row = el('div', 'acct');
      const text = el('div', 'acct-text');
      const head = el('div', 'acct-head');
      const state = st.installing ? [st.working || 'Getting it ready…', '']
        : !a.installed ? ['Not signed in', '']
        : st.checking ? ['Checking…', '']
          : st.working ? [st.working, '']
            : st.signedIn ? ['● Signed in', 'ok']
              : st.signedIn === false ? ['Not signed in', ''] : ['', ''];
      head.append(el('span', 'acct-name', a.name), el('span', `acct-state ${state[1]}`, state[0]));
      const what = a.plan.includes(a.maker) ? a.plan : `${a.plan} · ${a.maker}`;
      // Signed in: say which account, so a wrong one is noticed straight away.
      const acct = st.signedIn && st.account ? [st.account.name, st.account.detail].filter(Boolean).join(' · ') : '';
      const line = el('div', `shint${acct ? ' acct-who' : ''}`, st.problem ? st.problem : acct ? acct : what);
      text.append(head, line);
      const actions = el('div', 'acct-actions');
      const btn = (label, cls, fn) => { const b = el('button', cls, label); b.onclick = () => fn().catch((e) => { accountState[a.id] = { ...(accountState[a.id] || {}), working: '', problem: cleanError(e) }; draw(); }); actions.append(b); return b; };
      if (st.signing) {
        // signing in: the page can be reopened, or the attempt cancelled
        if (st.url) btn('Open the page again', 'ghost', () => api.signinOpen(st.url));
        btn('Cancel', 'ghost', async () => { cancelLinking(); });
      } else if (st.installing || st.checking || st.working) {
        // what is happening shows in the status text
      } else if (a.installed && st.signedIn) {
        if (!window.SETUP_WINDOW) btn('Use', 'ghost', async () => { closeSettings(); await useAgent(a); });
        btn('Sign out', 'ghost', async () => {
          const who = st.account && st.account.name ? ` (${st.account.name})` : '';
          if (!(await uiConfirm({ title: `Sign out of ${a.name}?`, body: [`This signs TGTHR out of the ${a.maker} account${who}.`, 'You can sign in again, with the same account or a different one.'], ok: 'Sign out', danger: true }))) return;
          accountState[a.id] = { working: 'Signing out…' };
          draw();
          accountState[a.id] = await api.acpSignOut(a.id);
          if (typeof chatMode === 'string' && chatMode === `agent:${a.id}`) { chatMode = 'local'; rememberAgentMode(''); if (typeof saveUi === 'function' && !window.SETUP_WINDOW) saveUi(); }
          else { try { if (localStorage.getItem('spark.agentMode') === `agent:${a.id}`) rememberAgentMode(''); } catch { /* nothing remembered */ } }
          if (typeof syncMode === 'function') syncMode();
          draw();
        });
      } else {
        const b = btn('Sign in', 'outline', () => signInTo(a));
        if (linking && linking !== a.id) { b.disabled = true; b.title = 'Another sign-in is under way.'; }
        if (a.installed && !window.SETUP_WINDOW) btn('Check again', 'ghost', () => check(a, true));
      }
      row.append(text, actions);
      list.append(row);
    }
  };
  // One button does the whole thing: fetch the agent if TGTHR does not have it yet, then start its sign-in.
  const signInTo = async (a) => { const ok = await linkAgent(a); if (ok && window.SETUP_WINDOW) rememberAgentMode(`agent:${a.id}`); }; // start the editor on the plan just linked
  const check = async (a, force) => {
    const cur = accountState[a.id];
    if (!a.installed || (cur && (cur.checking || cur.working || cur.signing || cur.installing))) return;
    if (!force && cur && cur.signedIn !== undefined) return;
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
      st.working = `Getting it ready… ${Math.round(p.bytes / 1e6)} MB`;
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
  const st = accountState[a.id] || {};
  if (!a.installed || st.signedIn !== true) {
    // Not known to be signed in: find out, and sign in if needed. The model button says what is happening.
    if (a.installed && st.checking) {
      // A check is already under way (a second click): wait for its answer instead of opening a sign-in page.
      for (let i = 0; i < 300 && accountState[a.id] && accountState[a.id].checking; i++) await new Promise((r) => setTimeout(r, 100));
    } else if (a.installed && linking !== a.id && !st.working) {
      // Look again: the earlier answer may be stale (signed in since, or the first look timed out).
      accountState[a.id] = { checking: true };
      showAccounts();
      try { accountState[a.id] = await api.acpStatus(a.id); } catch (e) { accountState[a.id] = { signedIn: false, problem: cleanError(e) }; }
      showAccounts();
    }
    if (!(accountState[a.id] && accountState[a.id].signedIn)) {
      const ok = await linkAgent(a);
      if (!ok) {
        const why = accountState[a.id] && accountState[a.id].problem;
        if (why) notice(`${a.name}: ${why}`, 'error');
        return;
      }
    }
    a = agents.find((x) => x.id === a.id) || a;
  }
  chatMode = `agent:${a.id}`;
  rememberAgentMode(chatMode);
  syncMode();
  if (typeof saveUi === 'function') saveUi();
}

// Keep an open model menu current as statuses and choices arrive.
let drawPlans = null; // redraws the "Your plans" part of the open menu
function updateModelMenu() { if (drawPlans && document.getElementById('model-menu')) drawPlans(); }

// ----- the model and thinking level inside a plan -----
// The lists come from the plan itself once it is signed in; TGTHR only shows them.
let openPlan = '';      // the plan whose models are showing in the menu
let allModels = false;  // "More models" was pressed
const levelName = (c) => (/^x-?high$/i.test(c.value) ? 'Extra' : `${c.name.charAt(0).toUpperCase()}${c.name.slice(1)}`);
// The "Default" entry only repeats another one, so it is left out wherever there is a real choice.
const realChoices = (o) => { const list = o.choices.filter((c) => c.value !== 'default'); return list.length ? list : o.choices; };
function planChoice(a) {
  const o = (accountState[a.id] || {}).options;
  if (!o) return { model: '', level: '' };
  const m = o.model && o.model.choices.find((c) => c.value === o.model.value);
  const l = o.level && o.level.choices.find((c) => c.value === o.level.value && c.value !== 'default');
  return { model: m ? m.name.replace(/\s*\(recommended\)$/i, '') : '', level: l ? levelName(l) : '' };
}
let choosing = Promise.resolve(); // one change at a time: each asks the agent what is now on offer
function choosePlanOption(a, kind, value) {
  const st = accountState[a.id];
  if (!st || !st.options || !st.options[kind]) return;
  st.options = { ...st.options, [kind]: { ...st.options[kind], value } }; // show it at once
  updateModelMenu();
  syncMode();
  choosing = choosing.then(async () => {
    try {
      const now = agentOf(effectiveMode());
      if (!now || now.id !== a.id) await useAgent(a); // choosing a plan's model means using that plan
      const o = await api.acpChoose(a.id, kind, value);
      if (o && accountState[a.id]) accountState[a.id].options = o;
    } catch (e) { notice(`${a.name}: ${cleanError(e)}`, 'error'); }
    updateModelMenu();
    syncMode();
  });
}
function planLabel(a) {
  const st = accountState[a.id] || {};
  if (st.signedIn) {
    const c = planChoice(a);
    return c.model ? [[c.model, c.level].filter(Boolean).join(' · '), ''] : ['Connected', 'ok'];
  }
  if (linking === a.id && !st.installing) return ['Signing in… · Cancel', 'link']; // clicking the row cancels it
  if (st.signing || st.installing || (linking === a.id)) return ['Signing in…', ''];
  if (st.checking || (a.installed && st.signedIn === undefined)) return ['Checking…', ''];
  return ['Sign in', 'link'];
}

let menuCleanup = null;
function closeModelMenu() { drawPlans = null; const m = document.getElementById('model-menu'); if (m) m.remove(); if (menuCleanup) { menuCleanup(); menuCleanup = null; } }

async function openModelMenu(ev) {
  ev.stopPropagation();
  if (document.getElementById('model-menu')) return closeModelMenu();
  if (!cloudInfo) return;
  await refreshAgents();
  checkAgents().catch(() => {});
  if (document.getElementById('model-menu')) return;
  const agentNow = agentOf(effectiveMode());
  const cloudNow = effectiveMode() === 'cloud';
  const menu = el('div');
  menu.id = 'model-menu';
  const row = (title, detail, on, run, tone = '') => {
    const b = el('button', `mm-row${on ? ' on' : ''}`);
    b.append(el('i', 'mm-dot'), el('span', 'mm-title', title), el('span', `mm-detail${tone ? ` ${tone}` : ''}`, detail));
    b.onclick = () => { closeModelMenu(); run(); };
    menu.append(b);
  };
  const locals = cloudInfo.localSets.filter((s) => s.fits).reverse();
  if (locals.length) menu.append(el('div', 'mm-head', 'On this computer'));
  for (const s of locals) row(s.name, s.installed ? s.coderName : `${s.coderName} · ${gbOf(s.downloadBytes)} download`, !cloudNow && !agentNow && cloudInfo.localSet === s.id, () => useLocalSet(s));
  const connected = cloudInfo.providers.filter((p) => p.model && (p.hasKey || p.keyOptional));
  if (connected.length) menu.append(el('div', 'mm-head', 'Cloud'));
  for (const p of connected) row(modelLabel(p), p.name, cloudNow && p.active, () => useCloudProvider(p));
  if (agents.length) menu.append(el('div', 'mm-head', 'Your plans'));
  const plans = el('div');
  menu.append(plans);
  let place = () => {};
  allModels = false;
  openPlan = '';
  drawPlans = () => {
    plans.textContent = '';
    const usingNow = agentOf(effectiveMode());
    for (const a of agents) {
      const st = accountState[a.id] || {};
      const o = st.signedIn ? st.options : null;
      const [label, tone] = planLabel(a);
      const b = el('button', `mm-row${usingNow && usingNow.id === a.id ? ' on' : ''}${openPlan === a.id ? ' open' : ''}`);
      b.dataset.agent = a.id;
      b.append(el('i', 'mm-dot'), el('span', 'mm-title', a.name), el('span', `mm-detail${tone ? ` ${tone}` : ''}`, label));
      if (o && o.model) {
        // A connected plan opens to show its models; the menu stays open while choosing.
        b.append(el('span', 'mm-chev', '›'));
        b.onclick = () => { openPlan = openPlan === a.id ? '' : a.id; allModels = false; drawPlans(); if (!usingNow || usingNow.id !== a.id) useAgent(a).then(() => updateModelMenu()); };
      } else if (linking === a.id && !st.installing) {
        b.title = 'Stop waiting for this sign-in';
        b.onclick = () => { cancelLinking(); };
      } else b.onclick = () => { closeModelMenu(); useAgent(a); };
      plans.append(b);
      if (!(o && o.model) || openPlan !== a.id) continue;
      const sub = el('div', 'mm-sub');
      const all = realChoices(o.model);
      const at = all.findIndex((c) => c.value === o.model.value);
      const shown = allModels || all.length <= 6 || at >= 5 ? all : all.slice(0, 5);
      for (const c of shown) {
        const r = el('button', 'mm-opt');
        r.append(el('span', 'mm-name', c.name.replace(/\s*\(recommended\)$/i, '')), el('span', 'mm-note', c.note), el('span', 'mm-tick', c.value === o.model.value ? '✓' : ''));
        r.title = c.note;
        r.onclick = () => choosePlanOption(a, 'model', c.value);
        sub.append(r);
      }
      if (shown.length < all.length) {
        const r = el('button', 'mm-opt more');
        r.append(el('span', 'mm-name', 'More models'));
        r.onclick = () => { allModels = true; drawPlans(); };
        sub.append(r);
      }
      if (o.level) {
        const line = el('div', 'mm-levels');
        line.append(el('span', 'mm-lab', 'Thinking'));
        for (const c of realChoices(o.level)) {
          const l = el('button', `mm-level${c.value === o.level.value ? ' on' : ''}`, levelName(c));
          if (c.note) l.title = c.note;
          l.onclick = () => choosePlanOption(a, 'level', c.value);
          line.append(l);
        }
        sub.append(line);
      }
      plans.append(sub);
    }
    place();
  };
  drawPlans();
  const more = el('button', 'mm-row mm-more');
  more.append(el('span', 'mm-title', connected.length ? 'Manage models' : 'Connect a cloud model'));
  more.onclick = () => { closeModelMenu(); openSettings(connected.length && cloudInfo.canRunLocal ? 'local' : 'cloud'); };
  const acct = el('button', 'mm-row mm-more');
  acct.append(el('span', 'mm-title', 'Manage accounts'));
  acct.onclick = () => { closeModelMenu(); openSettings('accounts'); };

  menu.append(more);
  menu.append(acct);
  document.body.append(menu);
  // Sits just above the button, kept inside the window.
  place = () => {
    const r = $('model-chip').getBoundingClientRect();
    menu.style.maxHeight = `${Math.max(160, r.top - 14)}px`;
    menu.style.overflowY = 'auto';
    const m = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(r.left - 8, window.innerWidth - m.width - 8))}px`;
    menu.style.top = `${Math.max(8, r.top - m.height - 6)}px`;
  };
  place();
  const away = (e) => { if (!(e.target instanceof Element && e.target.closest('#model-menu, #model-chip'))) closeModelMenu(); };
  const esc = (e) => { if (e.key === 'Escape') closeModelMenu(); };
  window.addEventListener('mousedown', away, true);
  window.addEventListener('keydown', esc, true);
  menuCleanup = () => { window.removeEventListener('mousedown', away, true); window.removeEventListener('keydown', esc, true); };
}

// Asked once before the first cloud request, and whenever nothing is connected.
async function cloudGate() {
  if (effectiveMode() !== 'cloud') return true;
  const p = activeProvider();
  if (!p || !p.model) {
    notice('Nothing is connected yet. Sign in to a plan (Claude, ChatGPT or Kimi), or add an API key under Cloud providers.');
    openSettings('accounts');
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
    if (!r.saved) notice('This computer has no secure storage for keys, so the key is kept only until you close TGTHR.');
  });
  key.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save.click(); } });
  keyRow.append(key, save);
  right.append(keyRow);

  const links = el('div', 'prow plinks');
  if (p.signIn) {
    const b = el('button', 'primary', p.hasKey ? 'Sign in again' : 'Sign in');
    b.title = `Opens ${p.name} in your browser. After you approve, TGTHR is connected: no key to copy.`;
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
    if (!cloudInfo.secureStorage) container.append(el('div', 'shint bad', 'This computer has no secure storage for keys. Keys you enter are kept only until you close TGTHR.'));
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
    box.append(el('div', 'shint', `${hw} The local model sets need ${cloudInfo.localNeedsGB} GB or more, so they are not available here. Sign in to a plan under Accounts, or add an API key under Cloud providers.`));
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
let finishingSink = null;
let finishingWired = false;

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
  const finishLabel = inSetupWindow ? 'Open TGTHR' : 'Finish';
  const finish = async () => {
    cloudInfo = await api.settingsSet({ setupDone: true });
    if (inSetupWindow && linking) rememberAgentMode(`agent:${linking}`); // they are finishing in the browser
    if (inSetupWindow) return api.setupFinish(); // opens the editor and closes this window
    closeWizard();
    syncMode();
  };
  const hw = cloudInfo.hardware;

  if (step === 'finishing') {
    h('Finishing installation');
    p('TGTHR is adding its AI agents. This happens once and can take a few minutes.', 'muted');
    const list = el('div', 'wprogress');
    box.append(list);
    const rows = new Map();
    const row = (a) => {
      const r = el('div', 'wprow');
      const state = el('span', 'wpstate', 'Waiting');
      const bar = el('div', 'wpbar');
      const fill = el('i');
      fill.style.width = '0%';
      bar.append(fill);
      r.append(el('span', 'wpname', a.name), state, bar);
      list.append(r);
      rows.set(a.id, { state, fill, mb: a.approxMB });
    };
    let moved = false;
    const next = () => { if (moved) return; moved = true; finishingSink = null; showWizard('check'); };
    finishingSink = (e) => {
      const r = rows.get(e.id);
      if (!r) return;
      if (e.state === 'installing') { r.state.textContent = `Installing… ${Math.round(e.bytes / 1e6)} MB`; r.fill.style.width = `${Math.min(96, (e.bytes / 1e6 / r.mb) * 100)}%`; }
      else if (e.state === 'done') { r.state.textContent = 'Installed'; r.state.classList.add('good'); r.fill.style.width = '100%'; }
      else if (e.state === 'failed') { r.state.textContent = 'Will be installed later'; r.fill.style.width = '0%'; }
    };
    if (!finishingWired) { finishingWired = true; api.onAgentsProgress((e) => { if (finishingSink) finishingSink(e); }); }
    button('Continue while this finishes', 'ghost', next);
    box.append(actions);
    $('wizard').hidden = false;
    api.agentsMissing().then((missing) => {
      if (!missing.length) return next();
      missing.forEach(row);
      return api.agentsInstallMissing().then(() => setTimeout(next, 900));
    }).catch(() => next());
    return;
  }
  if (step === 'check') {
    // Two columns: what this is and what the computer has on the left, the choices on the right.
    box.classList.add('wsplit');
    const intro = el('div', 'wintro');
    intro.append(el('div', 'wtitle', 'Set up TGTHR'));
    intro.append(el('p', 'muted', 'Run models on this computer, or use an AI account you already have. You can change this any time in Settings.'));
    const anyLocal = cloudInfo.localSets.some((s) => s.fits);
    const found = el('div', 'wfound');
    found.title = `How this was measured: ${hw.source}`;
    found.append(el('div', 'wfound-label', 'Detected on this computer'));
    const metric = el('div', 'wfound-metric');
    metric.append(el('span', 'wfound-num', `${hw.gb} GB`), el('span', 'muted', 'GPU memory'));
    found.append(metric);
    if (!anyLocal) found.append(el('div', 'wfound-note', `The local models need ${cloudInfo.localNeedsGB} GB or more, so this computer uses your AI accounts or an API key.`));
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
    option({ id: 'cloud', title: 'Your AI accounts', desc: 'Sign in with Claude, ChatGPT or Kimi, or use an API key. Your messages and code go to that provider.' });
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
        chatMode = 'local';
        rememberAgentMode('');
        if (s.installed) return await finish();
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
    p('You can also sign in to an AI account now, to use while the download runs or for harder tasks.', 'muted');
    button('Add an AI account too', 'ghost', () => showWizard('cloud'));
    button(finishLabel, 'primary', finish);
  } else if (step === 'api') {
    box.classList.add('wsplit');
    const intro = el('div', 'wintro');
    intro.append(el('div', 'wtitle', 'Use an API key'));
    intro.append(el('p', 'muted', cloudInfo.secureStorage
      ? 'Billed per use by the provider. Keys stay in this computer\'s secure storage and are sent only to the provider you choose.'
      : 'Billed per use by the provider. This computer has no secure storage, so keys are kept only until you close TGTHR.'));
    const side = el('div', 'wside');
    side.append(el('div', 'wsection', 'API key'));
    const list = el('div', 'plist');
    side.append(list);
    renderProviders(list);
    const back = el('button', 'wlink', '← Sign in with a plan instead');
    back.onclick = () => showWizard('cloud');
    side.append(back);
    button('Back', 'ghost', () => showWizard('cloud'));
    actions.append(el('span', 'spacer'));
    button(finishLabel, 'primary', finish);
    side.append(actions);
    box.append(intro, side);
    $('wizard').hidden = false;
    return;
  } else {
    box.classList.add('wsplit');
    const intro = el('div', 'wintro');
    intro.append(el('div', 'wtitle', 'Connect your AI'));
    intro.append(el('p', 'muted', 'Sign in with a plan you already pay for. Sign-in happens on each maker\'s own page; TGTHR never sees your login.'));
    const side = el('div', 'wside');
    side.append(el('div', 'wsection', 'Sign in with your plan'));
    const accounts = el('div');
    side.append(accounts);
    renderAccounts(accounts, true);
    const alt = el('div', 'walt');
    const go = el('button', 'wlink', 'Use an API key instead →');
    go.onclick = () => showWizard('api');
    alt.append(el('span', null, 'No subscription?'), go);
    side.append(alt);
    button('Back', 'ghost', () => showWizard('check'));
    actions.append(el('span', 'spacer'));
    button(finishLabel, 'primary', finish);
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
  setTimeout(() => checkAgents().catch(() => {}), 2500);

  $('mode').onchange = () => { if (agentOf(chatMode)) return; chatMode = $('mode').value === 'cloud' ? 'cloud' : 'local'; syncMode(); saveUi(); };
  $('cloud-badge').onclick = () => openSettings('cloud');
  $('model-chip').onclick = openModelMenu;
  syncMode();

  // The context meter also carries this chat's usage totals.
  const baseMeter = updateMeter;
  window.updateMeter = function meterAndSpend(info) { baseMeter(info); updateSpend(info && info.spend); };
  api.onAgentEvent((e) => {
    if (e.type === 'usage') updateSpend(e.total);
    // A plan turned out not to be signed in: correct the menu and start its sign-in straight away.
    if (e.type === 'error' && e.notSignedIn) {
      const a = agents.find((x) => x.id === e.notSignedIn);
      if (!a) return;
      accountState[a.id] = { signedIn: false };
      syncMode();
      linkAgent(a).then((ok) => { if (ok) notice(`${a.name} is signed in. Send your message again.`); });
    }
  });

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


}

Object.assign(window.__ui, {
  showWizard, closeWizard, syncMode, effectiveMode, getCloud: () => cloudInfo, setChatMode: (m) => { chatMode = m; if (String(m).startsWith('agent:')) rememberAgentMode(m); syncMode(); }, checkAgents,
});

// Coming back to the window, for example from the browser after signing in: look again at any plan
// that seemed signed out, so the menu and the model button are right without another click.
let lastPlanRecheck = 0;
window.addEventListener('focus', () => {
  if (typeof linking === 'undefined' || linking || Date.now() - lastPlanRecheck < 15000) return;
  const stale = agents.filter((a) => a.installed && (!accountState[a.id] || accountState[a.id].signedIn === false));
  if (!stale.length) return;
  lastPlanRecheck = Date.now();
  agentsChecked = false;
  for (const a of stale) delete accountState[a.id];
  checkAgents(true).catch(() => {});
});
