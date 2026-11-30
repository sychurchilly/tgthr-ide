'use strict';
// Spark's own pop-ups. Every question the app asks is drawn inside the window, in the app's style;
// nothing uses the operating system's message boxes.

// Ask a yes/no question. Resolves true if the main button is chosen, false otherwise.
//   uiConfirm({ title, body, ok: 'Download', cancel: 'Not now', danger: false })
function uiConfirm({ title, body = '', ok = 'OK', cancel = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const make = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
    const back = make('div', 'dlg-back');
    const box = make('div', 'dlg');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.append(make('div', 'dlg-title', title));
    for (const para of [].concat(body).filter(Boolean)) box.append(make('p', 'dlg-body', para));
    const actions = make('div', 'dlg-actions');
    const no = make('button', 'ghost', cancel);
    const yes = make('button', danger ? 'primary danger' : 'primary', ok);
    actions.append(no, yes);
    box.append(actions);
    back.append(box);
    const lastFocus = document.activeElement;
    const done = (value) => {
      window.removeEventListener('keydown', onKey, true);
      back.remove();
      if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch { /* it has gone */ } }
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
      else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); done(document.activeElement !== no); }
      else if (e.key === 'Tab') { e.preventDefault(); (document.activeElement === yes ? no : yes).focus(); }
    };
    window.addEventListener('keydown', onKey, true);
    no.onclick = () => done(false);
    yes.onclick = () => done(true);
    back.addEventListener('mousedown', (e) => { if (e.target === back) done(false); });
    document.body.append(back);
    yes.focus();
  });
}

window.uiConfirm = uiConfirm;
