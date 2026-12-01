// Installed agents: run a vendor's own coding agent (Claude Code, Codex, Gemini CLI, Kimi, Qwen Code)
// as a background process and talk to it with the Agent Client Protocol (JSON-RPC, one message per
// line, over the process's input and output).
//
// The agent signs in with the user's own account through its own tool. TGTHR never sees, stores or
// passes on a login: it only starts the program the user installed and shows what it does.

const { spawn, execFile, execFileSync } = require('child_process');
const fsp = require('fs/promises');
const path = require('path');

// Where TGTHR keeps the agents it installs, and what it runs them with. TGTHR's own program can act
// as the JavaScript runtime, so nothing else (Node.js, npm) has to be on the computer.
const home = { dir: '', runtime: process.execPath, npmCli: '' };
// Every agent script is started through this, so no program it launches ever shows a window.
const QUIET = path.join(__dirname, 'scripts', 'quiet.js');
function configure({ agentsDir, runtime, npmCli }) { home.dir = agentsDir; if (runtime) home.runtime = runtime; home.npmCli = npmCli || ''; }

// ----- TGTHR's own sign-ins -----
// Each agent is told to keep its settings and its sign-in in a folder that belongs to TGTHR, so a
// sign-in made elsewhere on the computer (the same tool in a terminal, another editor) is never
// picked up: the person signs in from TGTHR, once per installation. TGTHR only names the folder;
// what the tool stores inside it is the tool's own business and TGTHR never opens it.
const accountsDir = () => (home.dir ? path.join(path.dirname(home.dir), 'accounts') : '');
const ACCOUNT_VARS = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME', kimi: 'KIMI_CODE_HOME' };
// Keys and tokens in the environment would also count as "signed in" without anyone choosing to.
const BORROWED = ['CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_FOUNDRY_API_KEY', 'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_CUSTOM_HEADERS', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'KIMI_API_KEY', 'MOONSHOT_API_KEY'];
function agentEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (BORROWED.includes(k.toUpperCase())) delete env[k];
  const base = accountsDir();
  if (base) {
    for (const [id, name] of Object.entries(ACCOUNT_VARS)) {
      const dir = path.join(base, id);
      try { require('fs').mkdirSync(dir, { recursive: true }); } catch { /* the tool reports it if it cannot write there */ }
      env[name] = dir;
    }
  }
  return { ...env, ...extra };
}
// A fresh installation starts signed out of everything.
function forgetAccounts() {
  const base = accountsDir();
  if (!base) return false;
  try { require('fs').rmSync(base, { recursive: true, force: true }); return true; } catch { return false; }
}

// Each agent: the official package TGTHR installs, the program inside it that speaks the protocol,
// and roughly how much it downloads.
const AGENTS = {
  claude: {
    name: 'Claude', plan: 'Claude Pro or Max', maker: 'Anthropic',
    packages: ['@agentclientprotocol/claude-agent-acp'], entry: ['@agentclientprotocol/claude-agent-acp', 'claude-agent-acp'], args: [], approxMB: 440, cli: 'claude',
    needs: ['claude', 'npx'],
    command: (found) => ({ cmd: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'], env: { CLAUDE_CODE_EXECUTABLE: found.claude } }),
    install: 'npm install -g @anthropic-ai/claude-code',
    login: 'claude auth login', signIn: { cli: 'claude', args: ['auth', 'login'] },
    installUrl: 'https://claude.com/product/claude-code',
    loginHint: 'Run "claude" in the terminal and sign in with your Claude account, then send your message again.',
    sendsTo: 'Anthropic',
  },
  codex: {
    name: 'ChatGPT / Codex', plan: 'ChatGPT Plus or Pro', maker: 'OpenAI',
    packages: ['@agentclientprotocol/codex-acp'], entry: ['@agentclientprotocol/codex-acp', 'codex-acp'], args: [], approxMB: 470, cli: 'codex',
    needs: ['npx'],
    command: () => ({ cmd: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'] }),
    install: '',
    installUrl: 'https://nodejs.org',
    login: 'codex login', signIn: { cli: 'codex', args: ['login'] },
    loginHint: 'Run "npx -y @openai/codex login" in the terminal and sign in with ChatGPT, then send your message again.',
    sendsTo: 'OpenAI',
  },
  kimi: {
    name: 'Kimi', plan: 'Moonshot AI account', maker: 'Moonshot AI',
    packages: ['@moonshot-ai/kimi-code'], entry: ['@moonshot-ai/kimi-code', 'kimi'], args: ['acp'], approxMB: 60, cli: 'kimi',
    needs: ['kimi'],
    command: () => ({ cmd: 'kimi', args: ['acp'] }),
    install: '',
    installUrl: 'https://www.kimi.com/code/docs/en/',
    login: 'kimi login', signIn: { cli: 'kimi', args: ['login'] },
    loginHint: 'Run "kimi" in the terminal and use /login, then send your message again.',
    sendsTo: 'Moonshot AI',
  },
};

// ----- finding the programs -----
const found = new Map(); // program -> { at, path }
function which(program) {
  const hit = found.get(program);
  if (hit && Date.now() - hit.at < 20000) return hit.path;
  let p = '';
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', [program], { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    // On Windows prefer something that can actually be started (.exe or .cmd) over a bare shell script.
    p = lines.find((l) => /\.(exe|cmd|bat)$/i.test(l)) || lines[0] || '';
  } catch { p = ''; }
  found.set(program, { at: Date.now(), path: p });
  return p;
}

// ----- the copy TGTHR installed -----
const agentDir = (id) => path.join(home.dir, id);
// The script inside an installed package that a given command name starts, or '' if it is not there.
function binOf(dir, pkg, bin) {
  try {
    const base = path.join(dir, 'node_modules', ...pkg.split('/'));
    const j = JSON.parse(require('fs').readFileSync(path.join(base, 'package.json'), 'utf8'));
    const rel = typeof j.bin === 'string' ? j.bin : (j.bin || {})[bin];
    const abs = rel ? path.join(base, rel) : '';
    return abs && require('fs').existsSync(abs) ? abs : '';
  } catch { return ''; }
}
// An agent counts as installed only once its fetch has finished: the files appear long before that.
const localEntry = (id) => (home.dir && AGENTS[id] && !require('fs').existsSync(path.join(agentDir(id), '.installing')) ? binOf(agentDir(id), AGENTS[id].entry[0], AGENTS[id].entry[1]) : '');

// How to start an agent: TGTHR's own copy if it has one, otherwise one already on the computer.
function resolveAgent(id) {
  const spec = AGENTS[id];
  const script = localEntry(id);
  if (script) return { cmd: home.runtime, args: [QUIET, script, ...spec.args], env: { ELECTRON_RUN_AS_NODE: '1' }, shell: false };
  const paths = {};
  for (const n of spec.needs) {
    paths[n] = which(n);
    if (!paths[n]) return null;
  }
  const c = spec.command(paths);
  return { cmd: c.cmd, args: c.args, env: c.env || {}, shell: process.platform === 'win32' };
}

function listAgents() {
  return Object.entries(AGENTS).map(([id, a]) => {
    const mine = !!localEntry(id);
    const missing = mine ? [] : a.needs.filter((n) => !which(n));
    return { id, name: a.name, plan: a.plan, maker: a.maker, installed: missing.length === 0, missing, bySpark: mine, approxMB: a.approxMB, canInstall: !!home.npmCli, install: a.install, installUrl: a.installUrl || '', login: a.login, sendsTo: a.sendsTo };
  });
}

// ----- a record of the project's text files at the start of a request -----
// Agents often change files by running a command rather than with an edit tool. Comparing against
// this record afterwards finds those changes, so they can be shown and undone like any other.
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'release', 'out', 'target', '.venv', 'venv', '__pycache__', '.next', '.cache']);
const BASE_MAX_FILES = 800;
const BASE_MAX_FILE = 256 * 1024;
const BASE_MAX_TOTAL = 24 * 1024 * 1024;

// True for a path inside a folder the record does not look into.
// Folders tools create for their own use (".chrome-test-profile", ".test-artifacts", ".pytest_cache"...).
// The few hidden folders people do edit by hand are still followed.
const hiddenWorkDir = (name) => name.startsWith('.') && !['.github', '.vscode', '.husky', '.storybook', '.devcontainer', '.config'].includes(name);
async function looksLikeText(file) {
  let h;
  try {
    h = await fsp.open(file, 'r');
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await h.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead);
    if (head.includes(0)) return false;
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytesRead === buf.length ? head.subarray(0, head.length - 3) : head); } catch { return false; }
    return true;
  } catch { return false; } finally { try { await h?.close(); } catch { /* closed */ } }
}
const inSkippedDir = (rel) => String(rel).split('/').slice(0, -1).some((part) => SKIP_DIRS.has(part));

async function takeBaseline(root) {
  const files = new Map(); // rel -> { mtime, size, text } (text is null when the contents were not kept)
  files.complete = true;   // false once the limit is reached: beyond it, nothing is known about a file
  let total = 0;
  const walk = async (dir, rel) => {
    let items;
    try { items = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (files.size >= BASE_MAX_FILES) { files.complete = false; return; }
      const r = rel ? `${rel}/${it.name}` : it.name;
      const abs = path.join(dir, it.name);
      if (it.isDirectory()) { if (!SKIP_DIRS.has(it.name)) await walk(abs, r); continue; }
      // Links and anything else that is not a plain file: known to exist, contents not kept.
      if (!it.isFile()) { files.set(r, { mtime: 0, size: 0, text: null, special: true }); continue; }
      let st;
      try { st = await fsp.stat(abs); } catch { files.set(r, { mtime: 0, size: 0, text: null, special: true }); continue; }
      let text = null;
      if (st.size <= BASE_MAX_FILE && total + st.size <= BASE_MAX_TOTAL) {
        try { const b = await fsp.readFile(abs); if (!b.includes(0)) { text = b.toString('utf8'); total += st.size; } } catch { /* unreadable: not kept */ }
      }
      files.set(r, { mtime: st.mtimeMs, size: st.size, text });
    }
  };
  await walk(root, '');
  return files;
}

// ----- one running agent -----
const KIND_TOOL = { read: 'read_file', edit: 'edit_file', delete: 'edit_file', move: 'edit_file', search: 'search', execute: 'run_command' };
const AUTH_NEEDED = /auth|log ?in|sign ?in|credential|unauthori[sz]ed|api key/i;

class AcpAgent {
  constructor(id, root, clientVersion) {
    this.id = id;
    this.spec = AGENTS[id];
    this.root = root;
    this.clientVersion = clientVersion;
    this.child = null;
    this.buf = '';
    this.nextId = 1;
    this.waiting = new Map(); // request id -> { resolve, reject }
    this.sessionId = null;
    this.turn = null;         // the handlers for the request in progress
    this.tools = new Map();   // toolCallId -> { name, args, kind, done }
    this.stderr = '';
    this.work = Promise.resolve(); // keeps incoming messages in order while file snapshots are taken
    this.baseline = null;          // the project's files as they were when this request started
  }

  start() {
    const c = resolveAgent(this.id);
    if (!c) throw new Error(`${this.spec.name} is not installed. Open Settings > Accounts and choose Install.`);
    const q = (s) => (/^[\w@%+=:,./\\-]+$/.test(s) ? s : `"${String(s).replace(/"/g, '\\"')}"`);
    this.child = spawn(c.shell ? [c.cmd, ...c.args].map(q).join(' ') : c.cmd, c.shell ? [] : c.args, {
      cwd: this.root,
      env: agentEnv(c.env || {}),
      shell: c.shell, // tools found on the computer are .cmd files on Windows; TGTHR's own copies are started directly
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const child = this.child;
    // Writing to an agent that has just died raises an error on the stream; it is handled by the exit below.
    for (const s of [child.stdin, child.stdout, child.stderr]) s.on('error', () => {});
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => this.onData(d));
    this.child.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    const gone = (why) => {
      const err = new Error(`${this.spec.name} stopped${why ? `: ${why}` : ''}.${this.stderr.trim() ? ` ${this.stderr.trim().split(/\r?\n/).slice(-3).join(' ')}` : ''}`);
      for (const w of this.waiting.values()) w.reject(err);
      this.waiting.clear();
      if (this.child !== child) return; // an older process finishing after it was replaced
      this.child = null;
      this.sessionId = null;
    };
    this.child.once('exit', (code) => gone(code ? `exit code ${code}` : ''));
    this.child.once('error', (e) => gone(e.message));
  }

  get alive() { return !!this.child; }

  write(msg) {
    if (!this.child) throw new Error(`${this.spec.name} is not running.`);
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  }
  request(method, params, timeoutMs = 0) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      const done = (fn) => (v) => { clearTimeout(timer); this.waiting.delete(id); fn(v); };
      this.waiting.set(id, { resolve: done(resolve), reject: done(reject) });
      if (timeoutMs) timer = setTimeout(() => done(reject)(new Error(`${this.spec.name} did not answer in time.`)), timeoutMs);
      try { this.write({ id, method, params }); } catch (e) { done(reject)(e); }
    });
  }
  notify(method, params) { try { this.write({ method, params }); } catch { /* it has gone */ } }

  onData(chunk) {
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line || line[0] !== '{') continue; // some tools print a banner before speaking the protocol
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.method === undefined) {
        const w = this.waiting.get(msg.id);
        if (!w) continue;
        if (msg.error) { const e = new Error(msg.error.message || 'The agent reported an error.'); e.code = msg.error.code; e.data = msg.error.data; w.reject(e); }
        else w.resolve(msg.result);
        continue;
      }
      // Requests and notifications are handled one at a time, in the order they arrived.
      this.work = this.work.then(() => this.onIncoming(msg)).catch(() => {});
    }
  }

  async onIncoming(msg) {
    const isRequest = msg.id !== undefined && msg.id !== null;
    try {
      let result = null;
      if (msg.method === 'session/update') await this.onUpdate(msg.params && msg.params.update);
      else if (msg.method === 'session/request_permission') result = await this.onPermission(msg.params || {});
      else if (msg.method === 'fs/read_text_file') result = await this.readFile(msg.params || {});
      else if (msg.method === 'fs/write_text_file') result = await this.writeFile(msg.params || {});
      else if (isRequest) { this.write({ id: msg.id, error: { code: -32601, message: `TGTHR does not support ${msg.method}.` } }); return; }
      if (isRequest) this.write({ id: msg.id, result: result || {} });
    } catch (err) {
      if (isRequest) { try { this.write({ id: msg.id, error: { code: -32603, message: String(err.message || err) } }); } catch { /* gone */ } }
    }
  }

  // A path from the agent, as a path inside the project; null if it points anywhere else.
  inProject(p) {
    if (typeof p !== 'string' || !p) return null;
    const abs = path.resolve(this.root, p);
    const rel = path.relative(this.root, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join('/');
  }

  async readFile({ path: p, line, limit }) {
    const rel = this.inProject(p);
    if (!rel) throw new Error('TGTHR only gives agents access to files inside the open project.');
    let text = await fsp.readFile(path.join(this.root, rel), 'utf8');
    if (line || limit) {
      const lines = text.split('\n');
      const from = Math.max(0, (line || 1) - 1);
      text = lines.slice(from, limit ? from + limit : undefined).join('\n');
    }
    return { content: text };
  }

  async writeFile({ path: p, content }) {
    const rel = this.inProject(p);
    if (!rel) throw new Error('TGTHR only lets agents write files inside the open project.');
    if (this.turn) await this.turn.beforeChange(rel, this.before(rel));
    const abs = path.join(this.root, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, String(content ?? ''), 'utf8');
    if (this.turn) this.turn.changed(rel);
    return {};
  }

  // Find files changed since the request started by something other than an edit tool (usually a
  // command the agent ran), and record them so they show up as changes that can be undone.
  async catchUp() {
    const t = this.turn;
    const base = this.baseline;
    if (!t || !base) return;
    this.generated = this.generated || new Set(); // folders a command filled with generated files: not the assistant's edits
    const now = new Map();
    let walkedAll = true;
    const walk = async (dir, rel) => {
      let items;
      try { items = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const it of items) {
        if (now.size >= BASE_MAX_FILES * 2) { walkedAll = false; return; }
        const r = rel ? `${rel}/${it.name}` : it.name;
        const abs = path.join(dir, it.name);
        if (it.isDirectory()) { if (!SKIP_DIRS.has(it.name) && !hiddenWorkDir(it.name) && !this.generated.has(r)) await walk(abs, r); continue; }
        if (!it.isFile()) { now.set(r, { mtime: 0, size: 0, special: true }); continue; }
        try { const st = await fsp.stat(abs); now.set(r, { mtime: st.mtimeMs, size: st.size }); } catch { now.set(r, { mtime: 0, size: 0, special: true }); }
      }
    };
    await walk(this.root, '');
    // A folder that has just gained dozens of new files was filled by a tool (a browser profile, a
    // build, a cache), not written by the assistant: it is left out, now and for the rest of the request.
    const fresh = new Map();
    for (const [rel] of now) { if (!base.has(rel) && rel.includes('/')) { const top = rel.split('/')[0]; fresh.set(top, (fresh.get(top) || 0) + 1); } }
    for (const [top, n] of fresh) if (n > 40) this.generated.add(top);
    let found = 0;
    for (const [rel, cur] of now) {
      const was = base.get(rel);
      if (cur.special || (was && was.special)) continue;
      if (was && was.mtime === cur.mtime && was.size === cur.size) continue;
      if (this.generated.has(rel.split('/')[0]) && rel.includes('/')) continue;
      // Only text can be shown, reviewed and put back; anything else a command produced is left alone.
      if (!was && !(await looksLikeText(path.join(this.root, rel)))) { base.set(rel, { mtime: cur.mtime, size: cur.size, text: null }); continue; }
      found++;
      if (was && was.text === null) { was.mtime = cur.mtime; was.size = cur.size; continue; } // too large or not text: cannot be restored, so not listed
      // A file the record has never seen is only "new" if the record covered the whole project.
      // In a large project it may simply be a file beyond the limit, and must be left alone.
      if (!was && (!base.complete || cur.size > BASE_MAX_FILE)) continue;
      await t.beforeChange(rel, was ? was.text : null);
      t.changed(rel, { quiet: found > 3 }); // one or two files are shown being written; a batch is only listed
      base.set(rel, { mtime: cur.mtime, size: cur.size, text: was ? was.text : null, noted: true });
    }
    // Deletions can only be told apart from "not reached" when both passes covered everything.
    if (!base.complete || !walkedAll) return;
    for (const [rel, was] of base) {
      if (now.has(rel) || was.gone || was.text === null) continue;
      was.gone = true; // deleted by the agent: undo puts it back
      await t.beforeChange(rel, was.text);
      t.changed(rel);
    }
  }

  // The user saved this file themselves during the request: it is theirs, not the agent's.
  userSaved(rel) {
    const base = this.baseline;
    if (!base) return;
    fsp.stat(path.join(this.root, rel)).then(async (st) => {
      const was = base.get(rel);
      let text = was ? was.text : null;
      if (st.size <= BASE_MAX_FILE) { try { const b = await fsp.readFile(path.join(this.root, rel)); if (!b.includes(0)) text = b.toString('utf8'); } catch { /* keep what was known */ } }
      if (this.baseline === base) base.set(rel, { mtime: st.mtimeMs, size: st.size, text });
    }).catch(() => {});
  }

  // What a file held when this request started. undefined means "not known from the record", in
  // which case the caller falls back to what the agent reported. null means "it did not exist",
  // which makes Undo delete the file, so it is only ever returned when that is certain.
  before(rel, hint) {
    const base = this.baseline;
    if (!base) return hint;
    const was = base.get(rel);
    if (was) return was.text !== null ? was.text : hint;            // contents not kept: fall back
    if (!base.complete || inSkippedDir(rel)) return hint;           // outside what the record covers
    return null;                                                    // not there at the start: the agent created it
  }

  // A command as people would type it: agents often put "cd <the project> &&" in front, which says nothing.
  tidyCommand(command) {
    const text = String(command || '');
    const dir = this.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const short = text.replace(new RegExp(`^cd\\s+(["']?)${dir}[\\\\/]?\\1\\s*(&&|;)\\s*`), '');
    return short.trim() ? short : text;
  }
  // Type a command into the Output panel, then whatever it has printed so far.
  typeCommand(t, id, tool) {
    if (tool.typed || tool.denied || this.turn !== t) return;
    tool.typed = true;
    clearTimeout(tool.timer);
    t.emit({ type: 'cmd', phase: 'start', id, command: this.tidyCommand(tool.command || tool.title || 'command') });
    this.flushOutput(t, id, tool);
  }
  flushOutput(t, id, tool) {
    if (!tool.typed || !tool.held || this.turn !== t) return;
    const text = tool.held;
    tool.held = '';
    tool.lastChar = text.slice(-1);
    t.emit({ type: 'cmd', phase: 'data', id, text });
  }

  async onPermission({ toolCall, options }) {
    const opts = Array.isArray(options) ? options : [];
    const pick = (kinds) => { for (const k of kinds) { const o = opts.find((x) => x.kind === k); if (o) return o; } return null; };
    if (!this.turn) return { outcome: { outcome: 'cancelled' } };
    const tc = toolCall || {};
    // Take a copy of any file it is about to change, so the change can be undone.
    for (const loc of tc.locations || []) { const rel = this.inProject(loc.path); if (rel && /edit|delete|move/.test(tc.kind || 'edit')) await this.turn.beforeChange(rel, this.before(rel)); }
    let asked = this.tools.get(tc.toolCallId);
    const kindOf = tc.kind || (asked && asked.kind) || 'other';
    // What is being asked about: the command itself where there is one, not the tool's name ("Bash").
    const rawIn = tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : {};
    const said = (tc.content || []).map((c) => (c && c.type === 'content' && c.content && c.content.type === 'text' ? c.content.text : '')).join(' ').replace(/^Requesting approval to\s*/i, '').trim();
    const titled = String(tc.title || (asked && asked.title) || '').trim();
    const placeholder = !titled || /^(terminal|shell|bash|command|write|edit|read)$/i.test(titled);
    const subject = (kindOf === 'execute' && (rawIn.command || (asked && asked.command))) || (!placeholder && titled) || rawIn.command || (asked && asked.command) || rawIn.file_path || rawIn.path || (asked && asked.paths && asked.paths[0]) || said || titled || 'take an action';
    const what = this.tidyCommand(String(subject)).slice(0, 400);
    const askKind = kindOf === 'execute' || rawIn.command || (asked && asked.command) ? 'command' : /^(edit|delete|move)$/.test(kindOf) || /^(write|edit)\b/i.test(titled) ? 'edit' : kindOf === 'read' ? 'read' : 'action';
    if (!asked && tc.toolCallId) { asked = { title: String(tc.title || ''), kind: tc.kind || 'other', started: false, done: false, paths: [] }; this.tools.set(tc.toolCallId, asked); }
    if (asked) { asked.asking = true; clearTimeout(asked.timer); }
    const turn = this.turn;
    const ok = await turn.approve(what, askKind);
    if (asked) {
      asked.asking = false;
      if (ok) { asked.allowed = true; if (asked.started && asked.kind === 'execute') this.typeCommand(turn, tc.toolCallId, asked); }
      else asked.denied = true;
    }
    const chosen = ok ? pick(['allow_once', 'allow_always']) : pick(['reject_once', 'reject_always']);
    return chosen ? { outcome: { outcome: 'selected', optionId: chosen.optionId } } : { outcome: { outcome: 'cancelled' } };
  }

  async onUpdate(u) {
    if (u && u.sessionUpdate === 'config_option_update') { this.takeOptions(u.configOptions); return; }
    const t = this.turn;
    if (!u || !t) return;
    const textOf = (c) => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : '');
    if (u.sessionUpdate === 'agent_message_chunk') {
      let s = textOf(u.content);
      if (!s) return;
      // Words that follow a step are a new thought: without this they run straight on from the last sentence.
      if (this.afterTool && this.spoke && !/^\s*\n/.test(s)) s = `\n\n${s}`;
      this.afterTool = false;
      this.spoke = true;
      t.emit({ type: 'token', agent: 'coder', kind: 'content', text: s });
      return;
    }
    if (u.sessionUpdate === 'agent_thought_chunk') { const s = textOf(u.content); if (s) t.emit({ type: 'token', agent: 'coder', kind: 'reasoning', text: s }); return; }
    if (u.sessionUpdate === 'plan' || u.sessionUpdate === 'plan_update') {
      const entries = (u.entries || (u.plan && u.plan.entries) || []).map((e) => ({ text: String(e.content || ''), status: e.status || 'pending' })).filter((e) => e.text);
      t.emit({ type: 'plan', entries });
      return;
    }
    if (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update') return;

    let tool = this.tools.get(u.toolCallId);
    const first = !tool;
    if (!tool) { tool = { title: '', kind: 'other', started: false, done: false, paths: [] }; this.tools.set(u.toolCallId, tool); }
    if (u.title) tool.title = String(u.title);
    if (u.kind) tool.kind = u.kind;
    for (const loc of u.locations || []) { const rel = this.inProject(loc.path); if (rel && !tool.paths.includes(rel)) tool.paths.push(rel); }
    // Some agents name the file only in the tool's input.
    let raw = u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : {};
    // And some send that input as text, a piece at a time, before it is complete: read it once it is whole.
    if (!Object.keys(raw).length && u.status !== 'completed' && u.status !== 'failed') {
      const text = (u.content || []).map((c) => (c && c.type === 'content' && c.content && c.content.type === 'text' ? c.content.text : '')).join('').trim();
      if (text.startsWith('{') && text.endsWith('}')) { try { const parsed = JSON.parse(text); if (parsed && typeof parsed === 'object') raw = parsed; } catch { /* not complete yet */ } }
    }
    // An agent reading its own installed helpers (its skills, its settings) is not a step in the user's project.
    const own = accountsDir();
    if (own && [tool.title, u.title, raw.file_path, raw.path].some((v) => typeof v === 'string' && v.replace(/\\/g, '/').includes(own.replace(/\\/g, '/')))) tool.quiet = true;
    for (const k of ['file_path', 'path', 'abs_path', 'filePath', 'absolute_path', 'notebook_path']) { const rel = this.inProject(raw[k]); if (rel && !tool.paths.includes(rel)) tool.paths.push(rel); }
    if (tool.kind === 'execute' && typeof raw.command === 'string' && raw.command) tool.command = raw.command;
    // Some agents put the command in the title instead, once they know it ("Terminal" is only the placeholder).
    else if (tool.kind === 'execute' && !tool.command && tool.title && !/^(terminal|shell|bash|command)$/i.test(tool.title.trim())) tool.command = tool.title;
    const changes = /^(edit|delete|move)$/.test(tool.kind);
    // What a file held before the agent changed it, from the diff it reports.
    for (const c of u.content || []) {
      if (c && c.type === 'diff') {
        const rel = this.inProject(c.path);
        if (!rel) continue;
        if (!tool.paths.includes(rel)) tool.paths.push(rel);
        await t.beforeChange(rel, this.before(rel, c.oldText === undefined ? undefined : c.oldText));
      }
    }
    if (changes) for (const rel of tool.paths) await t.beforeChange(rel, this.before(rel));

    const fileTool = tool.kind === 'read' || changes;
    const running = tool.kind === 'execute';
    const over = u.status === 'completed' || u.status === 'failed';
    tool.seen = (tool.seen || 0) + 1;
    this.afterTool = true; // the agent's next words start a new paragraph
    if (Object.keys(raw).length) tool.inputKnown = true;
    for (const k of ['pattern', 'query', 'glob', 'regex']) if (typeof raw[k] === 'string' && raw[k] && !tool.query) tool.query = raw[k];
    // Housekeeping tools (the agent's own to-do list, its notes to itself) are not steps worth a line in the chat.
    if (!fileTool && !running && /^(todo ?(list|write)?|todo_write|update_plan|think)$/i.test(tool.title.trim())) tool.quiet = true;

    // What the chat line says: the same words whichever agent it is.
    const describe = () => {
      if (running) return ['run_command', { command: this.tidyCommand(tool.command || tool.title || 'command') }];
      if (fileTool && tool.paths[0]) return [KIND_TOOL[tool.kind], { path: tool.paths[0] }];
      if (tool.kind === 'search' || (tool.kind === 'read' && tool.query)) return ['search', { query: tool.query || tool.title }];
      return [tool.title || 'Working', {}];
    };
    // A step is announced once it can be named. Agents often open a tool with only a label
    // ("Terminal", "Read", "Bash") and send the command or the file a moment later, sometimes after
    // many small messages while its details are still being written.
    const ready = tool.quiet ? false
      : running ? (!!tool.command || over)
        : fileTool ? (tool.paths.length > 0 || tool.inputKnown || over)
          : true;
    if (!tool.started && ready) {
      tool.started = true;
      const [name, args] = describe();
      tool.said = [name, args];
      t.emit({ type: 'tool', agent: 'coder', id: u.toolCallId, name, args, phase: 'start' });
    }

    if (running) {
      // Output as it is printed. Agents send it in one of two ways: in pieces while the command runs
      // (a "terminal output" note on the update), or as text with the result. Text sent before the
      // result is something else (a description, or the command's own details) and is not output.
      const meta = u._meta && typeof u._meta === 'object' ? u._meta : {};
      for (const key of ['terminal_output_delta', 'terminal_output']) {
        const piece = meta[key];
        if (piece && typeof piece.data === 'string' && piece.data) { tool.live = true; tool.held = (tool.held || '') + piece.data; }
      }
      const ended = meta.terminal_exit;
      if (ended && typeof ended === 'object' && Number.isInteger(ended.exit_code)) tool.exit = ended.exit_code;
      if (over && !tool.live) {
        let text = (u.content || []).map((c) => (c && c.type === 'content' ? textOf(c.content) : '')).join('');
        if (!text) {
          const ro = u.rawOutput;
          text = typeof ro === 'string' ? ro : ro && typeof ro === 'object' ? [ro.stdout, ro.stderr, ro.output].filter((x) => typeof x === 'string' && x).join('\n') : '';
        }
        text = text.replace(/^\s*```[\w-]*\r?\n/, '').replace(/\r?\n```\s*$/, '');
        if (text) tool.held = (tool.held || '') + text;
      }
      // The command is typed into the Output panel when it actually runs: straight away for an agent
      // that does not ask, and only after the answer for one that asks first.
      if (tool.started && !tool.typed && !tool.denied && !tool.asking) {
        if (tool.allowed || over || tool.live || u.status === 'in_progress') this.typeCommand(t, u.toolCallId, tool);
        else if (!tool.timer) tool.timer = setTimeout(() => { if (!tool.asking) this.typeCommand(t, u.toolCallId, tool); }, 1500); // no question came: it is running
      }
      this.flushOutput(t, u.toolCallId, tool);
    }
    if (!tool.done && over) {
      tool.done = true;
      clearTimeout(tool.timer);
      if (running && tool.typed) {
        if (tool.lastChar && tool.lastChar !== '\n') t.emit({ type: 'cmd', phase: 'data', id: u.toolCallId, text: '\n' });
        // Some agents give the command's own exit code; otherwise go by whether the tool succeeded.
        const given = Number.isInteger(tool.exit) ? tool.exit : (u.rawOutput && typeof u.rawOutput === 'object' ? (u.rawOutput.exit_code ?? u.rawOutput.exitCode) : undefined);
        const code = Number.isInteger(given) ? given : (u.status === 'completed' ? 0 : 1);
        t.emit({ type: 'cmd', phase: 'end', id: u.toolCallId, code, status: code === 0 ? 'finished' : (Number.isInteger(given) ? 'exit code ' + given : 'failed') });
      }
      // The line in the chat ends with the best description there is now (the file or command may have been named late).
      const [name, args] = tool.quiet ? ['', {}] : describe();
      if (tool.started) t.emit({ type: 'tool', agent: 'coder', id: u.toolCallId, name: tool.said ? tool.said[0] : name, args: tool.said && JSON.stringify(tool.said[1]) !== '{}' ? tool.said[1] : args, ok: u.status === 'completed', phase: 'end' });
      if (changes && u.status === 'completed') for (const rel of tool.paths) t.changed(rel);
      // A command (or any tool that is not a plain read or search) may have changed files on its own.
      if (!/^(read|search|think|fetch)$/.test(tool.kind)) await this.catchUp();
    }
  }

  // What the agent offers to choose from (model, thinking level), as it last reported it.
  takeOptions(list) {
    if (!Array.isArray(list)) return;
    const o = readOptions(list);
    if (o.model || o.level || o.mode) { this.options = o; optionCache.set(this.id, o); }
  }
  async setOption(kind, value) {
    const o = this.options && this.options[kind];
    if (!o || !this.sessionId || o.value === value || !o.choices.some((c) => c.value === value)) return false;
    const r = await this.request('session/set_config_option', { sessionId: this.sessionId, configId: o.id, value }, 30000);
    if (r && Array.isArray(r.configOptions) && r.configOptions.length) this.takeOptions(r.configOptions);
    else this.options = { ...this.options, [kind]: { ...o, value } };
    return true;
  }
  // Put the person's chosen model and thinking level in force. The model goes first: the levels on
  // offer depend on it, and a level the new model does not have is simply left as the model's own.
  async applyPrefs() {
    // How much the agent asks before acting. TGTHR works one way for every kind of model: file edits
    // are written straight in, where they can be reviewed, kept or undone, and commands ask first.
    // Where the agent offers that way of working, choose it.
    const mode = this.options && this.options.mode;
    const want = mode && WORK_MODES.find((v) => mode.choices.some((c) => c.value === v));
    if (want && mode.value !== want && !this.modeTried) {
      this.modeTried = true; // once per start of the agent: if it refuses, it keeps its own way
      try { await this.setOption('mode', want); } catch { /* the agent keeps its own way of asking */ }
    }
    const p = prefs[this.id];
    if (!p) return;
    for (const kind of ['model', 'level']) {
      if (!p[kind]) continue;
      try { await this.setOption(kind, p[kind]); } catch { /* the agent keeps what it had */ }
    }
  }

  async connect() {
    if (this.sessionId) return;
    if (!this.child) this.start();
    const init = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
      clientInfo: { name: 'spark', title: 'TGTHR', version: this.clientVersion },
    }, 120000);
    const methods = Array.isArray(init && init.authMethods) ? init.authMethods : [];
    const open = () => this.request('session/new', { cwd: this.root, mcpServers: [] }, 120000);
    let s;
    try { s = await open(); } catch (err) {
      if (!(err.code === -32000 || AUTH_NEEDED.test(String(err.message)))) throw err;
      // Not signed in. Say so; the window then starts this plan's own sign-in, where it can be seen and cancelled.
      void methods;
      const e = new Error(`${this.spec.name} is not signed in.`);
      e.notSignedIn = this.id;
      this.dispose(); // start afresh once they have signed in
      throw e;
    }
    this.sessionId = s.sessionId;
    this.takeOptions(s.configOptions);
    await this.applyPrefs();
  }

  // Send one message and wait for the agent to finish. Returns the reason it stopped.
  async prompt(text, { emit, approve, beforeChange, changed, signal }) {
    // Stop can be pressed at any point, including while the agent is still starting up.
    const stopped = () => { const e = new Error('Stopped.'); e.stopped = true; return e; };
    if (signal.aborted) throw stopped();
    let sent = false;
    const cancel = () => {
      if (sent && this.sessionId) this.notify('session/cancel', { sessionId: this.sessionId });
      else this.dispose(); // not started yet: ending the process unblocks whatever is waiting
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await this.connect();
      if (signal.aborted) throw stopped();
      this.turn = { emit, approve, beforeChange, changed };
      this.tools.clear();
      try { this.baseline = await takeBaseline(this.root); } catch { this.baseline = null; }
      if (signal.aborted) throw stopped();
    } catch (err) {
      signal.removeEventListener('abort', cancel);
      this.turn = null;
      this.baseline = null;
      throw signal.aborted ? stopped() : err;
    }
    sent = true;
    try {
      let r;
      this.spoke = false;
      this.afterTool = false;
      await this.applyPrefs(); // a choice made since the last message
      if (signal.aborted) throw stopped();
      try { r = await this.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] }); }
      catch (err) {
        if (err.code === -32000 || /authentication required|not (logged|signed) in|please (log|sign) in|unauthori[sz]ed/i.test(String(err.message))) {
          const e = new Error(`${this.spec.name} is not signed in.`);
          e.notSignedIn = this.id;
          this.dispose(); // start afresh once they have signed in
          throw e;
        }
        throw err;
      }
      await this.work; // let the last updates finish
      await this.catchUp();
      return (r && r.stopReason) || 'end_turn';
    } finally {
      signal.removeEventListener('abort', cancel);
      // Only clear what this request set up: a later request may already be using the agent.
      if (this.turn && this.turn.emit === emit) { this.turn = null; this.baseline = null; }
    }
  }

  dispose() {
    const c = this.child;
    this.child = null;
    this.sessionId = null;
    if (c) { try { c.stdin.end(); } catch { /* closed */ } try { c.kill(); } catch { /* gone */ } }
  }
}

// ----- installing -----
function folderBytes(dir) {
  let n = 0;
  const stack = [dir];
  const fsx = require('fs');
  while (stack.length) {
    const d = stack.pop();
    let items;
    try { items = fsx.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const it of items) {
      const p = path.join(d, it.name);
      if (it.isDirectory()) stack.push(p);
      else { try { n += fsx.statSync(p).size; } catch { /* vanished */ } }
    }
  }
  return n;
}

// How to start one of an agent's own commands from TGTHR's copy: the program and its first arguments.
// null when TGTHR has no copy of it.
function cliCommand(cli) {
  const fsx = require('fs');
  if (cli === 'claude') {
    try {
      const scope = path.join(agentDir('claude'), 'node_modules', '@anthropic-ai');
      const pkg = fsx.readdirSync(scope).find((d) => /^claude-agent-sdk-/.test(d));
      const exe = pkg ? path.join(scope, pkg, process.platform === 'win32' ? 'claude.exe' : 'claude') : '';
      return exe && fsx.existsSync(exe) ? { cmd: exe, args: [], env: {} } : null;
    } catch { return null; }
  }
  const script = cli === 'codex' ? binOf(agentDir('codex'), '@openai/codex', 'codex') : cli === 'kimi' ? localEntry('kimi') : '';
  return script ? { cmd: home.runtime, args: [QUIET, script], env: { ELECTRON_RUN_AS_NODE: '1' } } : null;
}

// Small launchers so each agent's own command (for example "claude auth login") works by name in
// TGTHR's terminal, which has this folder on its path.
function writeLaunchers() {
  const fsx = require('fs');
  const bin = path.join(home.dir, 'bin');
  fsx.mkdirSync(bin, { recursive: true });
  const win = process.platform === 'win32';
  const put = (name, target, viaRuntime) => {
    if (!target) return;
    const file = path.join(bin, win ? `${name}.cmd` : name);
    const body = win
      ? (viaRuntime ? `@echo off\r\nchcp 65001 >nul\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${home.runtime}" "${QUIET}" "${target}" %*\r\n` : `@echo off\r\nchcp 65001 >nul\r\n"${target}" %*\r\n`)
      : (viaRuntime ? `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${home.runtime}" "${QUIET}" "${target}" "$@"\n` : `#!/bin/sh\nexec "${target}" "$@"\n`);
    fsx.writeFileSync(file, body);
    if (!win) fsx.chmodSync(file, 0o755);
  };
  // Claude Code is a program of its own inside the package Anthropic publishes.
  try {
    const scope = path.join(agentDir('claude'), 'node_modules', '@anthropic-ai');
    const pkg = fsx.readdirSync(scope).find((d) => /^claude-agent-sdk-/.test(d));
    const exe = pkg ? path.join(scope, pkg, win ? 'claude.exe' : 'claude') : '';
    if (exe && fsx.existsSync(exe)) put('claude', exe, false);
  } catch { /* not installed */ }
  put('codex', binOf(agentDir('codex'), '@openai/codex', 'codex'), true);
  put('kimi', localEntry('kimi'), true);
  return bin;
}
const launcherDir = () => path.join(home.dir, 'bin');

// The size of a folder, measured without holding up the rest of the app.
async function folderBytesAsync(dir) {
  let n = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let items;
    try { items = await fsp.readdir(d, { withFileTypes: true }); } catch { continue; }
    for (const it of items) {
      const p = path.join(d, it.name);
      if (it.isDirectory()) stack.push(p);
      else { try { n += (await fsp.stat(p)).size; } catch { /* vanished */ } }
    }
  }
  return n;
}

const installing = new Map(); // id -> promise
// Fetch an agent's official package into TGTHR's own folder. onProgress(bytesSoFar) while it downloads.
function installAgent(id, onProgress = () => {}) {
  const spec = AGENTS[id];
  if (!spec) return Promise.reject(new Error('Unknown agent.'));
  if (!home.npmCli) return Promise.reject(new Error('This build cannot install agents.'));
  if (installing.has(id)) return installing.get(id);
  const fsx = require('fs');
  const dir = agentDir(id);
  fsx.mkdirSync(dir, { recursive: true });
  const job = new Promise((resolve, reject) => {
    try { fsx.writeFileSync(path.join(dir, '.installing'), String(Date.now())); } catch { /* the folder check below still applies */ }
    const child = spawn(home.runtime, [QUIET, home.npmCli, 'install', '--prefix', dir, '--no-audit', '--no-fund', '--ignore-scripts', '--loglevel=error', ...spec.packages], {
      cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', npm_config_update_notifier: 'false' },
    });
    let err = '';
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    let measuring = false;
    const timer = setInterval(() => { if (measuring) return; measuring = true; folderBytesAsync(dir).then((n) => onProgress(n)).catch(() => {}).finally(() => { measuring = false; }); }, 2000);
    const end = (fn) => (v) => { clearInterval(timer); installing.delete(id); fn(v); };
    child.once('error', end((e) => reject(new Error(`Could not start the installer: ${e.message}`))));
    child.once('exit', end((code) => {
      // The marker goes only when the fetch really finished: until then the agent counts as missing.
      if (code === 0) { try { fsx.rmSync(path.join(dir, '.installing'), { force: true }); } catch { /* checked again below */ } }
      if (code === 0 && localEntry(id)) { try { writeLaunchers(); } catch { /* the agent still works without them */ } resolve({ id, bytes: folderBytes(dir) }); }
      else reject(new Error(`Installing ${spec.name} did not finish${err.trim() ? `: ${err.trim().split(/\r?\n/).slice(-2).join(' ')}` : '. Check the internet connection and try again.'}`));
    }));
  });
  installing.set(id, job);
  return job;
}

// The agents TGTHR has not fetched yet.
const missingAgents = () => Object.keys(AGENTS).filter((id) => !localEntry(id));

// Fetch every agent that is not here yet, one after another. Used while TGTHR is being installed
// and, as a fallback, the first time it starts. report({ id, name, state, bytes, message }).
async function installMissing(report = () => {}) {
  const out = { installed: [], failed: [] };
  for (const id of missingAgents()) {
    const name = AGENTS[id].name;
    report({ id, name, state: 'installing', bytes: 0 });
    try {
      const r = await installAgent(id, (bytes) => report({ id, name, state: 'installing', bytes }));
      report({ id, name, state: 'done', bytes: r.bytes });
      out.installed.push(id);
    } catch (err) {
      report({ id, name, state: 'failed', bytes: 0, message: String(err.message || err) });
      out.failed.push(id);
    }
  }
  return out;
}

// A folder left behind by an agent TGTHR no longer offers.
function removeRetired() {
  if (!home.dir) return;
  for (const old of ['gemini', 'qwen']) { try { require('fs').rmSync(agentDir(old), { recursive: true, force: true }); require('fs').rmSync(path.join(home.dir, 'bin', process.platform === 'win32' ? `${old}.cmd` : old), { force: true }); } catch { /* nothing to remove */ } }
}

function removeAgent(id) {
  if (!AGENTS[id] || !home.dir) return false;
  const a = running.get(id);
  if (a) { a.dispose(); running.delete(id); }
  require('fs').rmSync(agentDir(id), { recursive: true, force: true, maxRetries: 8, retryDelay: 300 });
  try { require('fs').rmSync(path.join(launcherDir(), process.platform === 'win32' ? `${AGENTS[id].cli}.cmd` : AGENTS[id].cli), { force: true }); } catch { /* nothing to remove */ }
  return true;
}

const INIT = (version) => ({ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false }, clientInfo: { name: 'spark', title: 'TGTHR', version } });

// ----- which account, and signing out -----
// Run one of an agent's own commands (through TGTHR's launcher for it) and return what it prints.
function runCli(cli, args, timeoutMs = 45000) {
  return new Promise((resolve) => {
    const done = (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}` });
    const c = cliCommand(cli);
    // TGTHR's own copy is started directly, so odd characters in the user's folder name cannot break it.
    if (c) return execFile(c.cmd, [...c.args, ...args], { windowsHide: true, timeout: timeoutMs, env: agentEnv(c.env) }, done);
    const file = which(cli);
    if (!file) return resolve({ ok: false, out: '' });
    if (process.platform === 'win32') execFile('cmd.exe', ['/d', '/c', file, ...args], { windowsHide: true, timeout: timeoutMs, env: agentEnv() }, done);
    else execFile(file, args, { timeout: timeoutMs, env: agentEnv() }, done);
  });
}

// Who is signed in, as far as the agent's own status command says. TGTHR reads only what the
// tool chooses to print; it never opens the tool's stored login.
async function accountInfo(id) {
  if (id === 'claude') {
    const r = await runCli('claude', ['auth', 'status']);
    try {
      const j = JSON.parse(r.out.slice(r.out.indexOf('{'), r.out.lastIndexOf('}') + 1));
      if (!j.loggedIn) return null;
      const plan = j.subscriptionType ? `${String(j.subscriptionType)[0].toUpperCase()}${String(j.subscriptionType).slice(1)} plan` : '';
      return { name: String(j.email || ''), detail: [j.orgName, plan].filter(Boolean).join(' · ') };
    } catch { return null; }
  }
  if (id === 'codex') {
    const r = await runCli('codex', ['login', 'status']);
    const line = r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || '';
    return /^logged in/i.test(line) ? { name: '', detail: line.replace(/^Logged in using /i, 'Signed in with ') } : null;
  }
  return null; // Kimi does not say which account is signed in
}

// Sign an agent out with its own command. This is the sign-in made from TGTHR; the same tool used
// outside TGTHR has its own and is not touched.
async function signOut(id, cwd, version) {
  if (id === 'claude') { await runCli('claude', ['auth', 'logout']); return true; }
  if (id === 'codex') { await runCli('codex', ['logout']); return true; }
  // Others: ask over the protocol.
  const a = new AcpAgent(id, cwd, version);
  try {
    a.start();
    await a.request('initialize', INIT(version), 120000);
    await a.request('logout', {}, 30000);
    return true;
  } finally { a.dispose(); }
}

// ----- accounts: is the agent signed in, and starting its own sign-in -----
// A sign-in the agent can carry out itself (it opens the browser), as opposed to an API key or a terminal step.
const ownSignIn = (methods) => (methods || []).find((m) => m && m.type !== 'terminal' && !/api.?key|gateway|custom/i.test(`${m.id} ${m.name || ''}`)) || null;

async function accountStatus(id, cwd, version) {
  const spec = AGENTS[id];
  if (!spec) throw new Error('Unknown agent.');
  if (!resolveAgent(id)) return { id, installed: false, missing: spec.needs.filter((n) => !which(n)) };
  const a = new AcpAgent(id, cwd, version);
  try {
    a.start();
    const init = await a.request('initialize', INIT(version), 150000);
    const methods = Array.isArray(init && init.authMethods) ? init.authMethods : [];
    let signedIn = true;
    let problem = '';
    try {
      const s = await a.request('session/new', { cwd, mcpServers: [] }, 120000);
      a.sessionId = s && s.sessionId;
      a.takeOptions(s && s.configOptions);
    }
    catch (err) {
      if (err.code === -32000 || AUTH_NEEDED.test(String(err.message))) signedIn = false;
      else { signedIn = false; problem = String(err.message || err).slice(0, 200); }
    }
    let account = signedIn ? await accountInfo(id).catch(() => null) : null;
    // Claude's connector opens a session even when nobody is signed in; its own status command is the
    // reliable answer. Without this, a new computer showed "Signed in" and then failed on first use.
    if (id === 'claude' && signedIn && !account) signedIn = false;
    if (!signedIn) account = null;
    if (signedIn) await a.applyPrefs();
    return { id, installed: true, signedIn, problem, signInHere: !!ownSignIn(methods), account, options: signedIn ? (a.options || null) : null };
  } catch (err) {
    return { id, installed: true, signedIn: false, problem: String(err.message || err).slice(0, 200), signInHere: false };
  } finally { a.dispose(); }
}

// Start the agent's own sign-in. Where the agent can do it itself, it opens the vendor's page in
// the browser and this resolves once that finishes. Otherwise the caller runs the returned command
// in the terminal, which is that tool's own sign-in too. TGTHR never sees the login either way.
let signingIn = null; // the agent process carrying out a sign-in of its own, so it can be cancelled
function cancelSignIn() { const a = signingIn; signingIn = null; if (a) a.dispose(); }

async function signIn(id, cwd, version) {
  const spec = AGENTS[id];
  if (!spec) throw new Error('Unknown agent.');
  cancelSignIn();
  const a = new AcpAgent(id, cwd, version);
  signingIn = a;
  try {
    a.start();
    const init = await a.request('initialize', INIT(version), 150000);
    const m = ownSignIn(Array.isArray(init && init.authMethods) ? init.authMethods : []);
    if (!m) return { terminal: spec.login };
    await a.request('authenticate', { methodId: m.id }, 10 * 60 * 1000);
    await a.request('session/new', { cwd, mcpServers: [] }, 120000);
    return { signedIn: true };
  } finally { if (signingIn === a) signingIn = null; a.dispose(); }
}

// ----- model and thinking level inside a plan -----
// Each agent says what can be chosen (its "config options"). TGTHR shows two of them: the model and
// the thinking level. The lists are the agent's own, so they are whatever the person's plan offers.
// The agents' own names for "accept file edits, ask before running commands".
const WORK_MODES = ['acceptEdits'];
const optionCache = new Map(); // agent id -> what it last offered
let prefs = {};                // agent id -> { model, level }: what the person chose
function setPrefs(p) { prefs = p && typeof p === 'object' ? { ...p } : {}; }
const getPrefs = () => prefs;
function readOptions(configOptions) {
  const pick = (category) => {
    const o = (configOptions || []).find((x) => x && x.category === category && x.type === 'select' && Array.isArray(x.options));
    if (!o) return null;
    const flat = o.options.flatMap((c) => (c && Array.isArray(c.options) ? c.options : [c])); // some agents group them
    const choices = flat.filter((c) => c && typeof c.value === 'string').map((c) => ({ value: c.value, name: String(c.name || c.value), note: String(c.description || '') }));
    return choices.length ? { id: String(o.id), value: String(o.currentValue), choices } : null;
  };
  return { model: pick('model'), level: pick('thought_level'), mode: pick('mode') };
}
// Remember a choice and return what is now on offer (the thinking levels change with the model).
async function chooseOption(id, kind, value, cwd, version) {
  if (!AGENTS[id] || !['model', 'level'].includes(kind)) throw new Error('Unknown choice.');
  prefs = { ...prefs, [id]: { ...(prefs[id] || {}), [kind]: String(value) } };
  const live = running.get(id);
  // A running agent that is idle takes it now; a busy one takes it before its next message.
  if (live && live.alive && live.sessionId && !live.turn) { await live.applyPrefs(); return live.options || optionCache.get(id) || null; }
  const a = new AcpAgent(id, cwd, version);
  try {
    a.start();
    await a.request('initialize', INIT(version), 150000);
    const s = await a.request('session/new', { cwd, mcpServers: [] }, 120000);
    a.sessionId = s && s.sessionId;
    a.takeOptions(s && s.configOptions);
    await a.applyPrefs();
    return a.options || null;
  } finally { a.dispose(); }
}

// One running agent per kind; a new chat or a different folder starts a fresh one.
const running = new Map();
function getAgent(id, root, clientVersion) {
  if (!AGENTS[id]) throw new Error('Unknown agent.');
  let a = running.get(id);
  if (a && (!a.alive || a.root !== root)) { a.dispose(); a = null; }
  if (!a) { a = new AcpAgent(id, root, clientVersion); running.set(id, a); }
  return a;
}
function disposeAll() { for (const a of running.values()) a.dispose(); running.clear(); }
// The user saved a file themselves while a request was running: do not count it as the agent's change.
function userSaved(root, rel) { for (const a of running.values()) if (a.root === root && a.turn) a.userSaved(rel); }

module.exports = { AGENTS, configure, listAgents, getAgent, disposeAll, accountStatus, signIn, installAgent, removeAgent, launcherDir, agentEnv, forgetAccounts, chooseOption, setPrefs, getPrefs, readOptions, missingAgents, installMissing, removeRetired, writeLaunchers, accountInfo, signOut, cliCommand, userSaved, cancelSignIn };
