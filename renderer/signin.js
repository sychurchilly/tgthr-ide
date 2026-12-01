'use strict';
// Signing in to an agent whose sign-in is a command-line step (Claude, Kimi). The agent's own
// sign-in command runs out of sight: it opens the maker's page in the browser, and TGTHR simply
// waits until the agent reports that it is signed in. Nothing is shown except a line of status on
// the row where the button was pressed. TGTHR never sees the login.

let signinSink = null; // receives what the running sign-in prints
let signinWired = false;
let signinCancel = null;

// Returns true once signed in. onUpdate({ text, url }) reports what to show while waiting.
function signInQuietly(agent, onUpdate = () => {}) {
  const api = window.spark;
  return new Promise((resolve) => {
    let over = false;
    let seen = '';
    let url = '';
    let poll = null;
    let limit = null;
    const finish = (ok, problem = '') => {
      if (over) return;
      over = true;
      clearInterval(poll);
      clearTimeout(limit);
      signinSink = null;
      signinCancel = null;
      api.signinStop().catch(() => {});
      resolve({ ok, problem });
    };
    let inFlight = null;
    // Never stack checks (each one starts the agent): a second caller gets the answer of the one under way.
    const check = () => {
      if (over) return Promise.resolve(false);
      if (inFlight) return inFlight;
      inFlight = (async () => {
        try { const st = await api.acpStatus(agent.id); if (st && st.signedIn) { finish(true); return true; } } catch { /* try again on the next round */ }
        return false;
      })().finally(() => { inFlight = null; });
      return inFlight;
    };
    signinSink = (e) => {
      if (over) return;
      if (e.type === 'data') {
        seen = (seen + e.data.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')).slice(-4000);
        const m = seen.match(/https:\/\/[^\s"'<>)\]]+/g);
        if (m && m[m.length - 1] !== url) { url = m[m.length - 1]; onUpdate({ text: `Finish signing in on ${agent.maker}'s page in your browser…`, url }); }
      } else if (e.type === 'exit') {
        // The tool ended: either it finished signing in, or it gave up.
        // A check that began before the tool finished may have looked too early: ask once more after it.
        check().then((ok) => (ok || over ? ok : check())).then((ok) => {
          if (ok || over) return;
          const last = seen.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() || '';
          finish(false, last ? `Sign-in did not complete: ${last.slice(0, 160)}` : 'Sign-in did not complete. Try again.');
        });
      }
    };
    if (!signinWired) { signinWired = true; api.onSignin((e) => { if (signinSink) signinSink(e); }); }
    signinCancel = () => finish(false, '');
    onUpdate({ text: `Opening ${agent.maker}'s sign-in page…`, url: '' });
    api.signinStart(agent.id, 120, 30).catch((e) => finish(false, String(e && e.message ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')));
    poll = setInterval(check, 5000);
    limit = setTimeout(() => finish(false, 'Sign-in timed out. Try again.'), 10 * 60 * 1000);
  });
}

function cancelSignIn() { if (signinCancel) signinCancel(); }

window.signInQuietly = signInQuietly;
window.cancelSignIn = cancelSignIn;
