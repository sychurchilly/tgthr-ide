'use strict';
/* global Terminal, FitAddon */
// Signing in to an agent whose sign-in is a command-line step (Claude, Kimi, Qwen). The agent's own
// sign-in runs inside a small window in Spark, so the person never has to open a terminal or leave
// the screen they are on. Spark only shows what the tool prints and passes on what is typed.

let signinSink = null; // receives output for the sign-in that is open
let signinWired = false;

function signInDialog(agent) {
  const api = window.spark;
  const make = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  return new Promise((resolve) => {
    const back = make('div', 'dlg-back');
    const box = make('div', 'dlg dlg-wide signin');
    box.setAttribute('role', 'dialog');
    box.append(make('div', 'dlg-title', `Sign in to ${agent.name}`));
    const hint = make('p', 'dlg-body', `This is ${agent.maker}'s own sign-in. Follow its steps here; it usually opens a page in your browser. Spark never sees your login.`);
    box.append(hint);
    const screen = make('div', 'signin-term');
    box.append(screen);
    const actions = make('div', 'dlg-actions');
    const open = make('button', 'outline', 'Open the sign-in page');
    open.hidden = true;
    const note = make('span', 'signin-note', '');
    const cancel = make('button', 'ghost', 'Cancel');
    const done = make('button', 'primary', 'I have signed in');
    actions.append(open, note, cancel, done);
    box.append(actions);
    back.append(box);
    document.body.append(back);

    const css = getComputedStyle(document.body);
    const term = new Terminal({
      fontSize: 12, fontFamily: css.getPropertyValue('--mono') || 'monospace', cursorBlink: true, convertEol: false, scrollback: 2000,
      theme: { background: css.getPropertyValue('--bg').trim() || '#0a0b0d', foreground: css.getPropertyValue('--text').trim() || '#edeff3' },
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(screen);
    try { fit.fit(); } catch { /* sized on the next frame */ }

    let over = false;
    let url = '';
    let seen = '';
    let poll = null;
    const finish = (ok) => {
      if (over) return;
      over = true;
      clearInterval(poll);
      signinSink = null;
      api.signinStop().catch(() => {});
      try { term.dispose(); } catch { /* already gone */ }
      back.remove();
      resolve(ok);
    };
    const check = async (quiet) => {
      try {
        const st = await api.acpStatus(agent.id);
        if (st && st.signedIn) { finish(true); return true; }
      } catch { /* try again on the next round */ }
      if (!quiet && !over) note.textContent = 'Not signed in yet. Finish the steps above, then try again.';
      return false;
    };

    signinSink = (e) => {
      if (over) return;
      if (e.type === 'data') {
        term.write(e.data);
        // Offer the sign-in address as a button, in case the tool could not open the browser itself.
        seen = (seen + e.data.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')).slice(-4000);
        const m = seen.match(/https?:\/\/[^\s"'<>)\]]+/g);
        if (m) { url = m[m.length - 1]; open.hidden = false; }
      } else if (e.type === 'exit') {
        note.textContent = 'Checking…';
        check(true).then((ok) => { if (!ok && !over) note.textContent = 'The sign-in ended without signing in. Close this and try again.'; });
      }
    };
    if (!signinWired) { signinWired = true; api.onSignin((e) => { if (signinSink) signinSink(e); }); }

    term.onData((d) => api.signinInput(d));
    open.onclick = () => { if (url) api.signinOpen(url).catch(() => {}); };
    cancel.onclick = () => finish(false);
    done.onclick = () => { note.textContent = 'Checking…'; check(false); };
    back.addEventListener('mousedown', (e) => { if (e.target === back) term.focus(); });

    api.signinStart(agent.id, term.cols, term.rows).then(() => term.focus()).catch((e) => { note.textContent = String(e && e.message ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); });
    // The tool finishes on its own when the browser step completes; this notices and closes.
    poll = setInterval(() => check(true), 6000);
  });
}

window.signInDialog = signInDialog;
