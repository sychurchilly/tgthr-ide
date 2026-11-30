'use strict';
// The setup window: the first thing a new install shows, before the editor opens.
// This file supplies the few helpers the shared setup screens (cloud.js) expect from the editor.

const $ = (id) => document.getElementById(id);
const api = window.spark;
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const cleanError = (e) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

let toastTimer = null;
function notice(text) {
  const t = $('setup-toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 7000);
}

window.SETUP_WINDOW = true;
window.__ui = {};
