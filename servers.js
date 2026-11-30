// Starts and stops the local model servers (llama.cpp) for the app.
// Servers run as hidden background processes; their output goes to log files.
// A model that is missing from disk is downloaded on request, with resume support.
// Which models are run is decided by the tier (see tiers.js) and can be swapped while running.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { TIERS } = require('./tiers');

// The original (large) set, kept under this name for scripts that import it.
const MODELS = TIERS.large.models.map((m) => ({ ...m }));

const START_TIMEOUT_MS = 240000;

class ModelServers {
  // llamaDir: folder containing the llama-server program
  // modelsDir: where downloads go; extraModelDirs: other folders to look in first
  // models: the list to run (defaults to the large set)
  constructor({ llamaDir, modelsDir, extraModelDirs = [], logDir, emit, models }) {
    this.llamaDir = llamaDir;
    this.modelsDir = modelsDir;
    this.extraModelDirs = extraModelDirs;
    this.logDir = logDir;
    this.emit = emit;
    this.children = new Map();
    this.downloading = false;
    this.downloadAbort = null;
    this.stopped = false;
    this.watchTimer = null;
    this.watching = false;
    this.useModels(models || MODELS);
  }

  useModels(models) {
    this.models = models;
    this.status = {};
    this.restarts = {};
    this.paused = new Set(); // models the user unloaded on purpose
    for (const m of models) this.status[m.key] = { label: m.label, state: 'checking', bytes: m.bytes, file: m.file, displayName: m.displayName, port: m.port };
  }

  // Switch to a different set of models: stop what is running, then bring up the new set.
  async setModels(models) {
    this.downloadAbort?.abort();
    const old = [...this.children.values()];
    this.children.clear();
    this.stopped = true; // quiets the exit handlers and any start loop still waiting
    for (const child of old) { try { child.kill(); } catch { /* already gone */ } }
    await new Promise((r) => setTimeout(r, 1200)); // let the old servers release their ports
    this.stopped = false;
    this.useModels(models);
    this.emit(this.snapshot());
    await this.ensureAll();
  }

  set(key, patch) {
    if (!this.status[key]) return;
    this.status[key] = { ...this.status[key], message: undefined, crashed: undefined, retry: undefined, ...patch };
    this.emit(this.snapshot());
  }
  snapshot() {
    return { models: this.status, downloading: this.downloading, modelsDir: this.modelsDir };
  }

  modelPath(m) {
    for (const dir of [...this.extraModelDirs, this.modelsDir]) {
      const p = path.join(dir, m.file);
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  async healthy(port) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
      return r.ok;
    } catch { return false; }
  }

  // Bring up every model that can be started. Models missing from disk are marked for download.
  async ensureAll() {
    const models = this.models;
    for (const m of models) {
      if (this.stopped || this.models !== models) return;
      if (this.paused.has(m.key)) continue;
      await this.ensure(m).catch((err) => this.set(m.key, { state: 'error', message: String(err.message || err) }));
    }
  }

  // Keep the models up: if one that was running disappears (it crashed, or a server that was
  // started outside the app was closed), start it again. Gives up after three tries per model.
  watch() {
    if (this.watchTimer) return;
    this.watchTimer = setInterval(async () => {
      if (this.watching || this.stopped) return;
      this.watching = true;
      try {
        for (const m of this.models) {
          const st = this.status[m.key];
          if (!st || this.paused.has(m.key)) continue;
          const lost = (st.state === 'ready' && !this.children.has(m.key) && !(await this.healthy(m.port))) || st.crashed;
          if (!lost || this.stopped) continue;
          this.restarts[m.key] = (this.restarts[m.key] || 0) + 1;
          if (this.restarts[m.key] > 3) {
            if (st.crashed) this.set(m.key, { state: 'error', message: 'The model keeps stopping. Use Retry to try again.' });
            continue;
          }
          await this.ensure(m).catch((err) => this.set(m.key, { state: 'error', message: String(err.message || err) }));
        }
      } finally {
        this.watching = false;
      }
    }, 4000);
  }

  // Manual retry from the setup panel: clear the give-up counters and try everything again.
  async retry() {
    this.restarts = {};
    await this.ensureAll();
  }

  // ----- one model at a time: unload, load, restart (from the model panel) -----

  async stopOne(key) {
    const m = this.models.find((x) => x.key === key);
    if (!m) return;
    this.paused.add(key);
    const child = this.children.get(key);
    this.children.delete(key);
    this.set(key, { state: 'stopped' });
    if (child) { try { child.kill(); } catch { /* already gone */ } }
  }

  async startOne(key) {
    const m = this.models.find((x) => x.key === key);
    if (!m) return;
    this.paused.delete(key);
    this.restarts[key] = 0;
    await this.ensure(m).catch((err) => this.set(key, { state: 'error', message: String(err.message || err) }));
  }

  async restartOne(key) {
    await this.stopOne(key);
    await new Promise((r) => setTimeout(r, 1000));
    await this.startOne(key);
  }

  async ensure(m) {
    if (this.children.has(m.key)) return;
    if (await this.healthy(m.port)) return this.set(m.key, { state: 'ready', external: true });
    const file = this.modelPath(m);
    if (!file) return this.set(m.key, { state: 'missing' });
    await this.start(m, file);
  }

  async start(m, file) {
    const exe = path.join(this.llamaDir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    if (!fs.existsSync(exe)) throw new Error(`llama.cpp was not found at ${this.llamaDir}`);
    fs.mkdirSync(this.logDir, { recursive: true });
    const logPath = path.join(this.logDir, `${m.key}.log`);
    const log = fs.openSync(logPath, 'w');
    this.set(m.key, { state: 'starting' });

    const child = spawn(exe, ['-m', file, '--alias', m.key, '--host', '127.0.0.1', '--port', String(m.port), ...m.args], {
      cwd: this.llamaDir,
      windowsHide: true, // no console window
      stdio: ['ignore', log, log],
    });
    fs.closeSync(log);
    this.children.set(m.key, child);
    let exited = false;
    child.once('exit', () => {
      exited = true;
      if (this.children.get(m.key) === child) this.children.delete(m.key);
      else return; // replaced or unloaded on purpose
      if (!this.stopped && this.status[m.key]?.state === 'ready') {
        this.set(m.key, { state: 'error', message: 'The model stopped. Restarting…', crashed: true });
      }
    });
    child.once('error', () => { exited = true; });

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.stopped || this.children.get(m.key) !== child) return;
      if (exited) throw new Error(`The model could not start. ${tail(logPath)}`);
      if (await this.healthy(m.port)) return this.set(m.key, { state: 'ready', external: false });
      await new Promise((r) => setTimeout(r, 600));
    }
    child.kill();
    throw new Error('The model server took too long to start.');
  }

  // Download every missing model, one at a time, then start it.
  async downloadMissing() {
    if (this.downloading) return;
    this.downloading = true;
    this.downloadAbort = new AbortController();
    const signal = this.downloadAbort.signal;
    const models = this.models;
    this.emit(this.snapshot());
    try {
      for (const m of models) {
        if (this.models !== models) break;
        if (this.status[m.key].state !== 'missing' && !(this.status[m.key].state === 'error' && !this.modelPath(m))) continue;
        try {
          const file = await this.download(m, signal);
          await this.start(m, file);
        } catch (err) {
          if (signal.aborted) { if (this.models === models) this.set(m.key, { state: 'missing' }); break; }
          this.set(m.key, { state: 'error', message: `Download failed: ${err.message || err}`, retry: true });
        }
      }
    } finally {
      this.downloading = false;
      this.downloadAbort = null;
      this.emit(this.snapshot());
    }
  }

  cancelDownload() { this.downloadAbort?.abort(); }

  // Downloads with the system's curl (it ships with Windows and macOS): it is several times faster
  // than Node's own HTTP client was in testing, and it resumes a partial file with "-C -".
  async download(m, signal) {
    fs.mkdirSync(this.modelsDir, { recursive: true });
    const dest = path.join(this.modelsDir, m.file);
    const part = `${dest}.part`;
    const sizeOf = () => { try { return fs.statSync(part).size; } catch { return 0; } };
    if (sizeOf() > m.bytes) fs.rmSync(part, { force: true });

    if (sizeOf() < m.bytes) {
      this.set(m.key, { state: 'downloading', received: sizeOf(), bytes: m.bytes });
      const winCurl = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe');
      const curl = process.platform !== 'win32' ? 'curl' : fs.existsSync(winCurl) ? winCurl : 'curl.exe';
      const child = spawn(curl,
        ['-L', '--fail', '--silent', '--show-error', '-C', '-', '--retry', '5', '--retry-delay', '3', '-o', part, m.url],
        { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      let errText = '';
      child.stderr.on('data', (d) => { errText += d; });
      const onAbort = () => { try { child.kill(); } catch { /* already gone */ } };
      signal.addEventListener('abort', onAbort, { once: true });
      const timer = setInterval(() => this.set(m.key, { state: 'downloading', received: sizeOf(), bytes: m.bytes }), 700);
      const code = await new Promise((resolve) => {
        child.once('exit', (c) => resolve(c));
        child.once('error', (e) => { errText += e.message; resolve(-1); });
      });
      clearInterval(timer);
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) throw new Error('paused');
      if (code !== 0) throw new Error(errText.trim().slice(0, 200) || `curl exited with code ${code}`);
    }

    if (sizeOf() !== m.bytes) {
      fs.rmSync(part, { force: true });
      throw new Error('the downloaded file had the wrong size and was removed');
    }
    fs.renameSync(part, dest);
    return dest;
  }

  stopAll() {
    this.stopped = true;
    clearInterval(this.watchTimer);
    this.downloadAbort?.abort();
    for (const child of this.children.values()) {
      try { child.kill(); } catch { /* already gone */ }
    }
    this.children.clear();
  }
}

function tail(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
    return lines.slice(-3).join(' ').slice(0, 300);
  } catch { return ''; }
}

module.exports = { ModelServers, MODELS };
