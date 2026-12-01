'use strict';
// TGTHR's own pop-ups. Every question the app asks is drawn inside the window, in the app's style;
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

// Ask for one line of text. Resolves the text, or null if cancelled.
function uiAsk({ title, placeholder = '', ok = 'OK', cancel = 'Cancel' }) {
  return new Promise((resolve) => {
    const make = (tag, cls, t) => { const n = document.createElement(tag); if (cls) n.className = cls; if (t !== undefined) n.textContent = t; return n; };
    const back = make('div', 'dlg-back');
    const box = make('div', 'dlg');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    const input = make('input', 'dlg-input');
    input.type = 'text';
    input.placeholder = placeholder;
    input.spellcheck = false;
    const actions = make('div', 'dlg-actions');
    const no = make('button', 'ghost', cancel);
    const yes = make('button', 'primary', ok);
    actions.append(no, yes);
    box.append(make('div', 'dlg-title', title), input, actions);
    back.append(box);
    const lastFocus = document.activeElement;
    const done = (value) => {
      window.removeEventListener('keydown', onKey, true);
      back.remove();
      if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch { /* it has gone */ } }
      resolve(value);
    };
    const onKey = (e) => {
      if (e.isComposing) return; // Enter is choosing a character, not answering
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); }
      else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); done(document.activeElement === no ? null : (input.value.trim() || null)); }
      else if (e.key === 'Tab') {
        // Keep the keyboard inside the dialog.
        e.preventDefault();
        const order = [input, no, yes];
        const at = order.indexOf(document.activeElement);
        order[(at + (e.shiftKey ? order.length - 1 : 1)) % order.length].focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    no.onclick = () => done(null);
    yes.onclick = () => done(input.value.trim() || null);
    back.addEventListener('mousedown', (e) => { if (e.target === back) done(null); });
    document.body.append(back);
    input.focus();
  });
}

// Show a block of text, such as a command's output, with a Close button.
function uiShow({ title, text = '', close = 'Close' }) {
  return new Promise((resolve) => {
    const make = (tag, cls, t) => { const n = document.createElement(tag); if (cls) n.className = cls; if (t !== undefined) n.textContent = t; return n; };
    const back = make('div', 'dlg-back');
    const box = make('div', 'dlg dlg-wide');
    box.setAttribute('role', 'dialog');
    box.append(make('div', 'dlg-title', title), make('pre', 'dlg-pre', text || '(no output)'));
    const actions = make('div', 'dlg-actions');
    const b = make('button', 'primary', close);
    actions.append(b);
    box.append(actions);
    back.append(box);
    const done = () => { window.removeEventListener('keydown', onKey, true); back.remove(); resolve(); };
    const onKey = (e) => { if (e.key === 'Escape' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); done(); } };
    window.addEventListener('keydown', onKey, true);
    b.onclick = done;
    back.addEventListener('mousedown', (e) => { if (e.target === back) done(); });
    document.body.append(back);
    b.focus();
  });
}

window.uiConfirm = uiConfirm;
window.uiShow = uiShow;
window.uiAsk = uiAsk;
