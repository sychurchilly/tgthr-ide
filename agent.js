// Two-model agent.
//   Classifier (small, fast): talks to the user, gathers context, writes a brief.
//   Coder (larger, slower):     receives only the brief + named files, proposes edits.
// Coder edits are staged in memory and only reach disk when the user accepts them.
const { exec, spawn } = require('child_process');
const { buildMap } = require('./projectmap');
const { textToolCalls } = require('./toolcalls');
const { chatAnthropic, authHeaders, explainHttp } = require('./providers');
const { SYSTEM: IMPROVER_SYSTEM, SCHEMA: BRIEF_SCHEMA, buildInput, parseBrief, enforceValues, renderBrief } = require('./improver');

const ENDPOINTS = {
  orchestrator: process.env.SPARK_ORCHESTRATOR_URL || 'http://127.0.0.1:8080',
  coder: process.env.SPARK_CODER_URL || 'http://127.0.0.1:8081',
  autocomplete: process.env.SPARK_AUTOCOMPLETE_URL || 'http://127.0.0.1:8082',
};

let ORCH_CONTEXT_TOKENS = 32768;  // the classifier server's context size
const AUTO_COMPACT_AT = 0.6;         // summarise the conversation when it passes this share of the context
const ORCH_MAX_STEPS = 24;
const DIRECT_MAX_STEPS = 40;       // coder-only mode: steps allowed for one request
const DIRECT_TOOL_CHARS = 16000;   // coder-only mode: how much of one tool result is kept in the conversation
const ORCH_NUDGE_AT = 4;   // steps of only reading/searching before a reminder to delegate
const ORCH_LOOK_LIMIT = 7; // after this many, the only tool offered is delegate_to_coder
const CODER_MAX_STEPS = 30;
let ORCH_HISTORY_CHARS = 60000; // rough budget, well under the 32K-token context
const CODER_FILE_CHARS = 60000;

// ---------- streaming chat ----------

async function streamChat(base, body, onDelta, signal, opts = {}) {
  const res = await fetch(opts.url || `${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }),
    signal,
  });
  if (!res.ok && opts.providerName) throw new Error(explainHttp(res.status, await res.text(), opts.providerName));
  if (!res.ok) {
    throw new Error(`Model server ${base} returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const dec = new TextDecoder();
  const msg = { role: 'assistant', content: '', tool_calls: [] };
  let buf = '';
  let finish = null;
  let usage = null;
  let timings = null;
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      let j;
      try { j = JSON.parse(data); } catch { continue; }
      if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
      if (j.usage) usage = j.usage;
      // llama.cpp reports its own measured generation speed with each token when asked to.
      if (j.timings) { timings = j.timings; if (opts.timings) onDelta({ kind: 'timings', tps: j.timings.predicted_per_second, n: j.timings.predicted_n }); }
      const c = j.choices && j.choices[0];
      if (!c) continue;
      const d = c.delta || {};
      if (d.content) { msg.content += d.content; onDelta({ kind: 'content', text: d.content }); }
      if (d.reasoning_content) onDelta({ kind: 'reasoning', text: d.reasoning_content });
      for (const tc of d.tool_calls || []) {
        const k = tc.index ?? 0;
        const cur = (msg.tool_calls[k] ||= { id: '', type: 'function', function: { name: '', arguments: '' } });
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name && !cur.function.name) cur.function.name = tc.function.name;
        if (tc.function?.arguments) {
          cur.function.arguments += tc.function.arguments;
          onDelta({ kind: 'tool_args', index: k, name: cur.function.name, text: tc.function.arguments });
        }
      }
      if (c.finish_reason) finish = c.finish_reason;
    }
  }
  msg.tool_calls = msg.tool_calls.filter(Boolean);
  if (!msg.tool_calls.length) delete msg.tool_calls;
  return { msg, finish, usage, timings };
}

// The plain fields every chat service understands (drops provider-specific extras kept in memory).
const wire = (messages) => messages.map((m) => {
  const o = { role: m.role, content: m.content ?? '' };
  if (m.tool_calls) o.tool_calls = m.tool_calls;
  if (m.tool_call_id) o.tool_call_id = m.tool_call_id;
  return o;
});

// One model call on whichever backend is in use: the local coder (backend is null) or a cloud provider.
// Returns { msg, usage, refusal? } with usage in one shape: input, output, cacheRead, cacheWrite,
// inputTotal (everything the model read), and cost (only when the provider itself reports it).
async function runChat(backend, messages, tools, onDelta, signal, localBody = {}) {
  if (!backend) {
    const r = await streamChat(ENDPOINTS.coder, { messages: wire(messages), ...(tools ? { tools } : {}), temperature: 0.15, timings_per_token: true, ...localBody }, onDelta, signal, { timings: true });
    const u = r.usage || {};
    return { msg: r.msg, tps: r.timings && r.timings.predicted_n > 0 ? r.timings.predicted_per_second : null, usage: { input: u.prompt_tokens || 0, output: u.completion_tokens || 0, cacheRead: 0, cacheWrite: 0, inputTotal: u.prompt_tokens || 0, cost: null } };
  }
  if (backend.kind === 'anthropic') {
    const r = await chatAnthropic({ apiKey: backend.apiKey, model: backend.model, messages, tools, onDelta, signal, baseURL: backend.baseUrl || undefined });
    r.usage.inputTotal = r.usage.input + r.usage.cacheRead + r.usage.cacheWrite;
    return r;
  }
  let r;
  try {
    r = await streamChat(null, { model: backend.model, messages: wire(messages), ...(tools ? { tools } : {}) }, onDelta, signal, {
      url: `${backend.baseUrl}/chat/completions`,
      headers: { ...authHeaders(backend.apiKey), ...(backend.provider === 'openrouter' ? { 'X-Title': 'TGTHR' } : {}) },
      providerName: backend.name,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (/fetch failed/i.test(String(err.message))) throw new Error(`Could not reach ${backend.name}. Check the internet connection and the address.`);
    throw err;
  }
  const u = r.usage || {};
  return {
    msg: r.msg,
    usage: {
      input: u.prompt_tokens || 0,
      output: u.completion_tokens || 0,
      cacheRead: (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0,
      cacheWrite: 0,
      inputTotal: u.prompt_tokens || 0,
      cost: typeof u.cost === 'number' ? u.cost : null, // OpenRouter reports the real charge; others do not
    },
  };
}

// Checks a tool call's arguments against the tool's declared fields before it is run.
function invalidArgs(name, args) {
  const tool = [...CODER_TOOLS, ...ORCH_TOOLS].find((t) => t.function.name === name);
  if (!tool) return null;
  const schema = tool.function.parameters || {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'The arguments must be a JSON object.';
  for (const key of schema.required || []) if (args[key] === undefined || args[key] === null) return `The "${key}" argument is missing.`;
  for (const [key, spec] of Object.entries(schema.properties || {})) {
    if (args[key] === undefined || args[key] === null) continue;
    if (spec.type === 'string' && typeof args[key] !== 'string') return `The "${key}" argument must be text.`;
    if (spec.type === 'array' && !Array.isArray(args[key])) return `The "${key}" argument must be a list.`;
  }
  return null;
}

// ---------- tool schemas ----------

const fn = (name, description, properties, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});
const str = (description) => ({ type: 'string', description });

const T_LIST = fn('list_dir', 'List files and folders in a workspace folder.', { path: str('Folder path relative to the workspace root. Use "" for the root.') });
const T_SEARCH = fn('search', 'Search all workspace files for a text string (case-insensitive). Returns matching lines with file and line number.', { query: str('Text to search for') }, ['query']);

const ORCH_TOOLS = [
  T_LIST,
  fn('read_file', 'Read part of a file with line numbers, to understand the code before briefing the coder.', {
    path: str('File path relative to the workspace root'),
    start_line: { type: 'integer', description: 'First line to read (default 1)' },
    end_line: { type: 'integer', description: 'Last line to read (default start_line + 250)' },
  }, ['path']),
  T_SEARCH,
  fn('run_command', 'Run a shell command in the workspace root (for example tests or a build). The user must approve it first.', { command: str('The command to run') }, ['command']),
  fn('delegate_to_coder', 'Hand a coding task to the coder model. The coder cannot see this conversation: it only sees the task text and the files you list. It edits the project files directly.', {
    task: str('A complete, self-contained brief: what to change, where, constraints, and any facts the coder needs. Be specific and concise.'),
    files: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative paths of the files the coder needs to see or edit' },
  }, ['task', 'files']),
];

const CODER_TOOLS = [
  fn('read_file', 'Read a whole file.', { path: str('File path relative to the workspace root') }, ['path']),
  T_LIST,
  T_SEARCH,
  fn('edit_file', 'Replace exact text in an existing file. old_string must match the file exactly. If the same text appears more than once, either set replace_all to true to change every occurrence, or include surrounding lines so it matches only one place.', {
    path: str('File path relative to the workspace root'),
    old_string: str('Exact text to replace'),
    new_string: str('Replacement text'),
    replace_all: { type: 'boolean', description: 'Set to true to replace every occurrence of old_string in the file' },
  }, ['path', 'old_string', 'new_string']),
  fn('write_file', 'Create a new file, or replace the entire contents of a file.', {
    path: str('File path relative to the workspace root'),
    content: str('Full file contents'),
  }, ['path', 'content']),
];

const RULES_FILES = ['TGTHR.md', 'SPARK.md', 'AGENTS.md', '.cursorrules']; // SPARK.md: the app's earlier name
const RULES_MAX_CHARS = 6000;
const MENTION_FILE_CHARS = 6000;
const MENTION_TOTAL_CHARS = 14000;
const MAX_CHECKPOINTS = 30;
const CHECKPOINT_SAVE_CHARS = 3_000_000;

const rulesBlock = (rules) => (rules ? `\n\n# Project rules (written by the user; always follow them)\n${rules}` : '');

const orchSystem = (ws, rules = '', map = '') => `${ORCH_BASE(ws)}${ENV_BLOCK}${rulesBlock(rules)}${map ? `\n\n# Project map (files, with the main things defined in each)\nUse this to choose files. Do not list folders or open files just to find out what exists.\n${map}` : ''}`;

CODER_TOOLS.push(fn('run_command', 'Run a short shell command in the project root to check your work (tests, build, lint, type-check). The user may be asked to approve it. Do not start servers or anything that keeps running.', { command: str('The command to run') }, ['command']));

const ORCH_BASE = () => `You are the classifier inside TGTHR, a local code editor. You work inside one project folder, the workspace root. Every path is relative to that folder: write "src/app.js" or "main.py", and never start a path with the project folder's own name.

Your job is to understand the request, gather only the context that matters, and direct a separate coder model.
- For questions about the code, use list_dir, search and read_file, then answer directly and briefly.
- You never write or edit code yourself. For any code change, call delegate_to_coder.
- The coder cannot see this conversation. Its brief must stand alone: state the goal, the exact files and functions involved, constraints, and the key facts you found. Leave out everything it does not need.
- Copy exact values into the brief character for character: URLs, IDs, keys, names, numbers, and wording the user gave. Never write "the correct URL" or "the provided credentials" in place of the value itself. Say what text to replace and what to replace it with.
- Act, do not announce. Never end a reply with "Let me update it" or "I will proceed": if a change or a command is needed, call the tool in the same turn. Ask a question only when you truly cannot proceed.
- When the user asks you to run something, run it yourself with run_command. Do not hand them a command to run instead.
- Only say a file was changed if the coder's result lists it under files changed. If the coder changed nothing, say that plainly and delegate again with a better brief.
- If a command fails the same way twice, do not run it a third time. Quote the actual error text to the user and try a different approach.
- Look at the most relevant file or two before delegating so the brief is accurate, then delegate. Do not read every file: the coder can read and search files itself, so a brief that names the likely files and says what to look for is enough.
- For a change that touches many files (a theme, a rename), find where the thing is defined, then delegate. Do not open each file one by one.
- After the coder returns, tell the user in two or three sentences what was changed. The edits are already saved in the project; the user can undo them.
- When you give the user a command to run, put it alone in its own fenced code block so they can copy it with one click. One command per block.
- All paths are relative to the workspace root.`;

const CODER_SYSTEM = `You are the coder inside TGTHR, a local code editor. You receive a brief and the relevant files.

- Make the requested change with edit_file (preferred for existing files) or write_file (new files or full rewrites).
- Match the existing code style. Change only what the brief asks for.
- If you need a file you were not given, use read_file, list_dir or search.
- Your edits are saved straight to the project files and the user watches them live; you do not need to ask for confirmation.
- If a tool reports an error, read the message, fix the call and try again.
- If the brief or the project rules name a check command (tests, build, lint, type-check), run it with run_command after your edits and fix any errors it reports. Never start a long-running process such as a dev server.
- When finished, reply with a two or three sentence summary of what you changed and stop.`;

const NL2 = String.fromCharCode(10, 10);
const LF1 = String.fromCharCode(10);

// Phrases a model uses when it says it is about to act. Used to catch "announce and stop".
const ANNOUNCES = /(let me|i will|i'll|i am going to|i'm going to|i can now)\b[^.?!]{0,80}\b(updat|mak|creat|proceed|run|fix|chang|add|writ|implement|apply|correct|do (that|this|it)|try)/i;

// Facts about the machine the commands run on, so the models stop guessing Linux habits.
const ENV_BLOCK = process.platform === 'win32' ? NL2 + [
  '# Environment',
  '- This is Windows. run_command runs in cmd.exe, in the project root.',
  '- Run Python with "python" (or "py"), never "python3". Install packages with "python -m pip install <name>".',
  '- Set a variable with "set NAME=value", not "export". Chain commands with "&&".',
  '- If a program is missing, install it with winget, for example "winget install -e --id Python.Python.3.13", then run the original command again.',
  '- Never start something that keeps running (a server, a watcher); commands are stopped after two minutes.',
].join(LF1) : NL2 + [
  '# Environment',
  '- This is ' + (process.platform === 'darwin' ? 'macOS' : 'Linux') + '. run_command runs in the default shell, in the project root.',
  '- Run Python with "python3". Install packages with "python3 -m pip install <name>".',
  '- Never start something that keeps running (a server, a watcher); commands are stopped after two minutes.',
].join(LF1);
const COMPACT_SYSTEM = 'Summarise this conversation between a user and a coding assistant so the work can continue from your summary alone. Cover: what the user is building and what they want; decisions made; each file created or changed and what changed in it; anything asked for that is not finished; and preferences the user stated. Name files exactly. Plain text, under 400 words, no preamble.';

// Coder-only mode: the coder model talks to the user and does the work itself.
const DIRECT_BASE = [
  'You are the coding assistant inside TGTHR, a local code editor. You talk with the user and do the work yourself with your tools.',
  'You work inside one project folder, the workspace root. Every path is relative to it; never start a path with the project folder name.',
  '',
  '- Act, do not announce. If a change or a command is needed, call the tool now. Ask a question only when you truly cannot proceed.',
  '- Use the exact values the user gives (URLs, IDs, keys, names, numbers), character for character. Never leave a placeholder where the user gave you the real value.',
  '- Before editing a file you have not seen, read it. Use the project map below to find files; do not guess file names.',
  '- Use edit_file for changes to existing files and write_file for new files or full rewrites. When the same text appears in several places and all of them must change, set replace_all to true.',
  '- When a change applies in several places (for example the same setting repeated in four functions), change every one of them, then read the file once to confirm none were missed.',
  '- If a tool reports an error, the change did NOT happen. Read the message, fix the call and try again. Never report success for an edit that was refused.',
  '- When the user asks you to run something, run it with run_command and tell them what the output shows. If a command fails the same way twice, stop repeating it and explain the actual error.',
  '- Your edits are saved straight to the project and the user watches them live. Do not paste whole files into the chat.',
  '- Finish with two or three plain sentences: what you changed, and anything that still needs the user.',
].join(LF1);
const directSystem = (rules = '', map = '') => DIRECT_BASE + ENV_BLOCK + rulesBlock(rules) + (map ? NL2 + '# Project map (files, with the main things defined in each)' + LF1 + map : '');

const INLINE_SYSTEM = `You edit code inside an editor. You are given part of a file with a marked selection and an instruction.
Reply with only the code that should replace the selection. No explanation, no markdown fences, no text before or after.
Keep the original indentation and style. If the selection is empty, reply with the code to insert at that point.`;

// ---------- agent ----------

class Agent {
  constructor(ws, { emit, approve, reviewBrief }) {
    this.ws = ws;
    this.emit = emit;
    this.approve = approve;
    this.reviewBrief = reviewBrief || (async (text) => ({ ok: true, text }));
    this.pending = new Map(); // rel path -> { original: string|null }
    this.checkpoints = [];    // one per user message: { id, files: { path: content before | null } }
    this.restoredNote = false;
    this.reset();
  }

  // ----- project rules -----

  async readRules() {
    for (const name of RULES_FILES) {
      try {
        if (await this.ws.exists(name)) {
          const text = (await this.ws.readText(name)).replace(/<!--[\s\S]*?-->/g, '').replace(/\n{3,}/g, '\n\n').trim();
          if (text) return text.length > RULES_MAX_CHARS ? `${text.slice(0, RULES_MAX_CHARS)}\n[rules cut at ${RULES_MAX_CHARS} characters]` : text;
        }
      } catch { /* unreadable rules file: carry on without it */ }
    }
    return '';
  }

  // Files the user pointed at with @path in their message: attach their contents.
  async mentionBlock(text) {
    const seen = new Set();
    let out = '';
    let budget = MENTION_TOTAL_CHARS;
    for (const m of String(text).matchAll(/(?:^|\s)@(?:"([^"\n]+)"|([^\s@]+))/g)) {
      const raw = m[1] !== undefined ? m[1] : m[2].replace(/[),.;:!?]+$/, '');
      let key;
      try { key = this.ws.rel(this.ws.abs(raw)); } catch { continue; }
      if (seen.has(key) || !(await this.ws.exists(key))) continue;
      seen.add(key);
      try {
        const body = await this.ws.readText(key);
        const cut = body.slice(0, Math.min(MENTION_FILE_CHARS, budget));
        budget -= cut.length;
        out += `\n\n[Attached file: ${key}${cut.length < body.length ? ' (first part only; use read_file for the rest)' : ''}]\n${cut}`;
      } catch { /* a folder or unreadable file: name it only */ }
      if (budget <= 0) break;
    }
    if (seen.size) out = `\n\n[The user pointed at: ${[...seen].join(', ')}. Include these files when you delegate.]${out}`;
    return out;
  }

  // ----- checkpoints: undo everything the agent did since a given message -----

  startCheckpoint(id) {
    this.checkpoints.push({ id, files: {} });
    if (this.checkpoints.length > MAX_CHECKPOINTS) this.checkpoints.shift();
  }

  async restoreCheckpoint(id) {
    const idx = this.checkpoints.findIndex((c) => c.id === id);
    if (idx < 0) throw new Error('This restore point is no longer available.');
    // Walk from the newest back to the chosen one; the oldest "before" content for each file wins.
    const target = new Map();
    for (let i = this.checkpoints.length - 1; i >= idx; i--) {
      for (const [p, original] of Object.entries(this.checkpoints[i].files)) target.set(p, original);
    }
    const out = [];
    for (const [p, original] of target) {
      if (original === null) { await this.ws.remove(p); out.push({ path: p, deleted: true }); }
      else { await this.ws.writeText(p, original); out.push({ path: p, deleted: false }); }
      const pend = this.pending.get(p);
      if (pend && pend.original === original) this.pending.delete(p);
    }
    this.checkpoints.length = idx;
    this.restoredNote = true;
    this.emit({ type: 'changes', files: this.listChanges() });
    return out;
  }

  reset() {
    this.messages = [{ role: 'system', content: orchSystem(this.ws) }];
    this.checkpoints = [];
    this.turns = []; // recent { user, reply } pairs, shown to the prompt improver for context
    this.spend = { requests: 0, input: 0, output: 0, cacheRead: 0, cost: 0, costRequests: 0 };
    this.briefLogId = null;
    this.gen = (this.gen || 0) + 1; // lets a run that is still unwinding know it has been replaced
    this.abort?.abort();
    this.abort = null;
    this.busy = false;
  }

  stop() { this.abort?.abort(); }

  // Which model does the work this turn: null for the local models, or a cloud provider's details.
  setBackend(backend) { this.backend = backend || null; }
  contextLimit() { return this.backend ? (this.backend.contextTokens || 128000) : ORCH_CONTEXT_TOKENS; }
  historyChars() { return this.backend ? Math.min(Math.round(this.contextLimit() * 1.8), 600000) : ORCH_HISTORY_CHARS; }

  // A model call that also keeps the running totals for cloud use.
  async call(messages, tools, onDelta, signal) {
    const started = Date.now();
    let lastShown = 0;
    const tap = (d) => {
      if (d.kind !== 'timings') return onDelta(d);
      // Live speed while a local model writes: the server's own measurement, shown twice a second.
      if (d.n >= 8 && d.tps > 0 && Date.now() - lastShown > 500) { lastShown = Date.now(); this.emit({ type: 'speed', tps: d.tps, live: true }); }
    };
    const r = await runChat(this.backend, messages, tools, tap, signal);
    // Local: the server's measured generation speed. Cloud: tokens written divided by the whole
    // request time (which includes the wait before the first token, so it never overstates).
    const secs = (Date.now() - started) / 1000;
    const tps = this.backend ? (r.usage && r.usage.output > 0 && secs > 0 ? r.usage.output / secs : null) : r.tps;
    if (tps) this.emit({ type: 'speed', tps, tokens: r.usage ? r.usage.output : 0, basis: this.backend ? 'request' : 'generation' });
    this.addSpend(r.usage);
    return r;
  }

  // Totals for this chat. Tokens are exact. Cost is only ever a figure the provider itself reported.
  addSpend(usage) {
    if (!this.backend || !usage) return;
    const s = this.spend;
    s.requests++;
    s.input += usage.inputTotal || 0;
    s.output += usage.output || 0;
    s.cacheRead += usage.cacheRead || 0;
    if (typeof usage.cost === 'number') { s.cost += usage.cost; s.costRequests++; }
    this.emit({ type: 'usage', provider: this.backend.name, model: this.backend.model, total: { ...s } });
  }

  // Swap in another chat's saved state (or a blank one).
  loadState(state) {
    this.reset();
    this.pending.clear();
    this.contextUsed = 0;
    this.restoredNote = false;
    this.importState(state);
    this.emit({ type: 'changes', files: this.listChanges() });
  }

  // ----- saving and restoring -----

  exportState() {
    // Keep the newest checkpoints that fit a size cap, so the session file stays small.
    const checkpoints = [];
    let size = 0;
    for (let i = this.checkpoints.length - 1; i >= 0; i--) {
      const c = this.checkpoints[i];
      size += Object.values(c.files).reduce((n, v) => n + (v ? v.length : 0), 0);
      if (size > CHECKPOINT_SAVE_CHARS) break;
      checkpoints.unshift(c);
    }
    return { messages: this.messages.slice(1), pending: [...this.pending.entries()], checkpoints, turns: this.turns.slice(-12), spend: this.spend };
  }
  importState(state) {
    if (!state) return;
    if (Array.isArray(state.messages)) {
      this.messages = [this.messages[0], ...state.messages.filter((m) => m && typeof m.role === 'string' && m.role !== 'system')];
      this.dropUnfinishedTurn();
    }
    if (state.spend && typeof state.spend === 'object') this.spend = { ...this.spend, ...state.spend };
    if (Array.isArray(state.turns)) this.turns = state.turns.filter((t) => t && typeof t.user === 'string');
    if (Array.isArray(state.checkpoints)) {
      this.checkpoints = state.checkpoints.filter((c) => c && c.id !== undefined && c.files && typeof c.files === 'object');
    }
    if (Array.isArray(state.pending)) {
      for (const entry of state.pending) {
        // Entries with "proposed" come from the older staged-edit format and were never written to disk.
        if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[1] && !('proposed' in entry[1])) {
          this.pending.set(entry[0], { original: entry[1].original ?? null, ...(typeof entry[1].last === 'string' ? { last: entry[1].last } : {}) });
        }
      }
    }
  }

  // A turn that was stopped or interrupted can end with a tool call that has no result,
  // which the models cannot continue from. Remove that unfinished tail.
  // After a stop or an error the history can end with a tool request that was never fully answered,
  // which model services reject. Remove just that; the user's request and the finished work stay.
  dropUnfinishedTurn() {
    const m = this.messages;
    let i = m.length - 1;
    let results = 0;
    while (i > 0 && m[i].role === 'tool') { results++; i--; }
    const last = m[i];
    if (last && last.role === 'assistant' && last.tool_calls && last.tool_calls.length > results) m.length = i; // some calls had no result
  }

  // ----- pending changes -----

  // Edits are written straight to the project folder. For each changed file we keep the
  // content it had before the agent touched it, so the user can undo the change.
  listChanges() {
    return [...this.pending.entries()].map(([path, c]) => ({ path, isNew: c.original === null }));
  }
  // How many lines each pending change added and removed (for the summary shown in the chat).
  async changeStats() {
    const out = [];
    for (const [rel, c] of this.pending.entries()) {
      let now = '';
      try { now = await this.ws.readText(rel); } catch { /* removed by hand */ }
      const [added, removed] = lineDelta(c.original || '', now);
      out.push({ path: rel, isNew: c.original === null, added, removed });
    }
    return out;
  }
  async getChange(rel) {
    const c = this.pending.get(rel);
    if (!c) return null;
    let now = '';
    try { now = await this.ws.readText(rel); } catch { /* file was removed by hand */ }
    return { original: c.original, proposed: now };
  }
  // Keep one part of a change: the remembered "before" text takes that part, so it no longer counts as a difference.
  setOriginal(rel, text) {
    const c = this.pending.get(rel);
    if (!c) return false;
    c.original = String(text);
    this.emit({ type: 'changes', files: this.listChanges() });
    return true;
  }
  // A tracked file was renamed or deleted by the user: keep the record pointing at the right place.
  pathMoved(from, to) {
    for (const [p, c] of [...this.pending.entries()]) {
      if (p === from || p.startsWith(`${from}/`)) { this.pending.delete(p); this.pending.set(to + p.slice(from.length), c); }
    }
    for (const cp of this.checkpoints) for (const p of Object.keys(cp.files)) {
      if (p === from || p.startsWith(`${from}/`)) { cp.files[to + p.slice(from.length)] = cp.files[p]; delete cp.files[p]; }
    }
    this.emit({ type: 'changes', files: this.listChanges() });
  }
  pathRemoved(rel) {
    for (const p of [...this.pending.keys()]) if (p === rel || p.startsWith(`${rel}/`)) this.pending.delete(p);
    this.emit({ type: 'changes', files: this.listChanges() });
  }
  // Keep: stop tracking the change (the file stays as the agent left it).
  keepChange(rel) {
    if (rel) this.pending.delete(rel); else this.pending.clear();
    this.emit({ type: 'changes', files: this.listChanges() });
  }
  // Undo: put the file back to what it was, or delete it if the agent created it.
  async undoChange(rel, force = false) {
    const targets = rel ? [rel] : [...this.pending.keys()];
    const out = [];
    for (const p of targets) {
      const c = this.pending.get(p);
      if (!c) continue;
      // If the file is no longer what the assistant left, undoing would also discard later changes: ask first.
      if (!force && typeof c.last === 'string') {
        let now = null;
        try { now = (await this.ws.exists(p)) ? await this.ws.readText(p) : null; } catch { now = null; }
        if (now !== null && now.replace(/\r\n/g, '\n') !== c.last.replace(/\r\n/g, '\n')) { out.push({ path: p, conflict: true }); continue; }
      }
      if (c.original === null) { await this.ws.remove(p); out.push({ path: p, deleted: true }); }
      else { await this.ws.writeText(p, c.original); out.push({ path: p, deleted: false }); }
      this.pending.delete(p);
    }
    this.emit({ type: 'changes', files: this.listChanges() });
    return out;
  }

  async current(rel) {
    const key = this.ws.rel(this.ws.abs(rel));
    if (await this.ws.exists(key)) return { key, text: await this.ws.readText(key), exists: true };
    return { key, text: '', exists: false };
  }
  // Remember what a file held before something outside this class changes it (an installed agent
  // edits files itself). known: the earlier text if the agent reported it; otherwise read from disk.
  async snapshot(rel, known) {
    const key = this.ws.rel(this.ws.abs(rel));
    const cp = this.checkpoints[this.checkpoints.length - 1];
    const firstInTurn = cp && !(key in cp.files);
    if (this.pending.has(key) && !firstInTurn) return key;
    const before = known !== undefined ? known : ((await this.ws.exists(key)) ? await this.ws.readText(key) : null);
    if (!this.pending.has(key)) this.pending.set(key, { original: before });
    if (firstInTurn) cp.files[key] = before;
    return key;
  }

  // One request carried out by an installed agent (Claude Code, Codex, Gemini CLI and so on).
  // The agent does the work with its own tools; this keeps TGTHR's chat, undo and checkpoints in step.
  async sendExternal({ text, activeFile, selection, checkpointId }, external) {
    if (this.busy) return;
    this.busy = true;
    const gen = this.gen;
    const startedAt = Date.now();
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.startCheckpoint(checkpointId ?? Date.now());
    let prompt = String(text || '');
    if (activeFile) prompt += `\n\n[Open in the editor: ${activeFile}]`;
    if (selection) prompt += `\n[Selected text]\n${String(selection).slice(0, 4000)}`;
    let reply = '';
    const touched = new Set();
    // What the editor has been shown for each file so far this request, so each change is written in from
    // where the last one left off. One change at a time per request, in the order they happened.
    const shown = new Map();
    let writes = Promise.resolve();
    const TYPE_LIMIT = 300000; // larger files are shown at once
    const reportWrite = (rel, quiet = false) => {
      writes = writes.then(async () => {
        if (gen !== this.gen) return;
        let after = null;
        try { after = (await this.ws.exists(rel)) ? await this.ws.readText(rel) : null; } catch { after = null; }
        const tracked = this.pending.get(rel);
        // The file as it stood when this request began is in this request's checkpoint (empty if the agent created it).
        const cp = this.checkpoints[this.checkpoints.length - 1];
        const atStart = cp && typeof cp.files[rel] === 'string' ? cp.files[rel] : '';
        const before = shown.has(rel) ? shown.get(rel) : atStart;
        shown.set(rel, after === null ? '' : after);
        if (tracked && after !== null) tracked.last = after;
        if (quiet) this.emit({ type: 'file_written', path: rel, quiet: true }); // one of a batch: listed, not opened
        else if (after === null || after.length > TYPE_LIMIT || before.length > TYPE_LIMIT) this.emit({ type: 'file_written', path: rel });
        else if (before !== after) this.emit({ type: 'file_written', path: rel, before, after });
      }).catch(() => {});
    };
    try {
      const stop = await external.prompt(prompt, {
        signal,
        // Marked as coming from an installed agent: its file changes reach the editor as a separate, ordered event.
        emit: (e) => { if (gen !== this.gen) return; if (e.type === 'token' && e.kind === 'content') reply += e.text; this.emit(e.type === 'tool' ? { ...e, external: true } : e); },
        approve: (what, kind) => this.approve(what, kind),
        beforeChange: async (rel, known) => { try { await this.snapshot(rel, known); } catch { /* outside the project: not tracked */ } },
        changed: (rel, how) => { touched.add(rel); if (gen === this.gen) { this.emit({ type: 'changes', files: this.listChanges() }); reportWrite(rel, how && how.quiet); } },
      });
      await writes;
      if (gen !== this.gen) return;
      this.emit({ type: 'message_end', agent: 'coder' });
      // Drop entries for files that ended up exactly as they started.
      for (const [p, c] of [...this.pending.entries()]) {
        let now;
        try { now = (await this.ws.exists(p)) ? await this.ws.readText(p) : null; } catch { continue; } // not text: left listed as it is
        if (now === c.original) this.pending.delete(p);
      }
      this.emit({ type: 'changes', files: this.listChanges() });
      this.turns.push({ user: text, reply: reply.slice(0, 4000) });
      if (this.turns.length > 12) this.turns.shift();
      if (signal.aborted || stop === 'cancelled') this.emit({ type: 'stopped' });
      else {
        if (stop === 'refusal') this.emit({ type: 'notice', text: 'The agent declined this request.' });
        else if (stop === 'max_tokens' || stop === 'max_turn_requests') this.emit({ type: 'notice', text: 'The agent stopped because it reached its limit for one request. Send another message to continue.' });
        this.emit({ type: 'done', ms: Date.now() - startedAt });
      }
    } catch (err) {
      if (gen !== this.gen) return;
      this.emit({ type: 'changes', files: this.listChanges() });
      if (signal.aborted) this.emit({ type: 'stopped' });
      else if (err && err.notSignedIn) this.emit({ type: 'error', message: `${err.message} Signing you in now: finish in your browser, then send your message again.`, notSignedIn: err.notSignedIn });
      else this.emit({ type: 'error', message: String(err && err.message ? err.message : err) });
    } finally {
      if (gen === this.gen) this.busy = false;
    }
  }

  // Write a file to disk, remembering its original content the first time.
  async writeChange(key, next) {
    const cp = this.checkpoints[this.checkpoints.length - 1];
    const firstInTurn = cp && !(key in cp.files);
    if (!this.pending.has(key) || firstInTurn) {
      const before = (await this.ws.exists(key)) ? await this.ws.readText(key) : null;
      if (!this.pending.has(key)) this.pending.set(key, { original: before });
      if (firstInTurn) cp.files[key] = before;
    }
    await this.ws.writeText(key, next);
    this.pending.get(key).last = next;
    if (this.pending.get(key).original === next) this.pending.delete(key);
    this.emit({ type: 'changes', files: this.listChanges() });
  }

  // Route streamed model output to the UI. Text goes to the chat; the arguments of the
  // coder's file-editing calls are forwarded as they arrive so the editor can show them live.
  deltaHandler(agent) {
    return (d) => {
      if (d.kind === 'tool_args') {
        if (agent === 'coder' && (d.name === 'write_file' || d.name === 'edit_file')) {
          this.emit({ type: 'tool_stream', index: d.index, name: d.name, text: d.text });
        }
        return;
      }
      this.emit({ type: 'token', agent, ...d });
    };
  }

  // ----- shared tools -----

  async toolList(args) {
    const entries = await this.ws.listDir(args.path || '');
    if (!entries.length) return '(empty folder)';
    return entries.map((e) => (e.dir ? `${e.path}/` : e.path)).join('\n');
  }
  async toolSearch(args) {
    const hits = await this.ws.search(args.query);
    return hits.length ? hits.join('\n') : `No matches for "${args.query}".`;
  }

  // ----- orchestrator -----

  async send({ text, activeFile, selection, think, checkpointId, direct, review }) {
    direct = !!direct || !!this.backend; // cloud models read the request themselves: no orchestrator step
    if (this.busy) return;
    this.busy = true;
    const gen = this.gen;
    const startedAt = Date.now();
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.dropUnfinishedTurn();
    this.startCheckpoint(checkpointId ?? Date.now());
    if (this.contextInfo().used > this.contextLimit() * AUTO_COMPACT_AT) {
      try {
        if (await this.compact(signal)) this.emit({ type: 'notice', text: 'This chat was getting long, so the earlier part was summarised to free up space. Nothing in your project changed.' });
      } catch { /* carry on uncompacted; old tool output is still trimmed below */ }
    }
    // Refresh the standing context: project rules and an up-to-date map of the project.
    this.rules = await this.readRules();
    let map = '';
    try { map = await buildMap(this.ws); } catch { /* the map is a convenience; carry on without it */ }
    this.messages[0] = { role: 'system', content: directSystem(this.rules, map) };
    const attachments = await this.mentionBlock(text);
    let extras = attachments;
    if (this.restoredNote) {
      extras += '\n\n[Note: the user restored the project files to an earlier state. Earlier edits in this conversation may no longer exist; read a file again before changing it.]';
      this.restoredNote = false;
    }
    if (activeFile) extras += `\n\n[Open in the editor: ${activeFile}]`;
    if (selection) extras += `\n[Selected text]\n${selection.slice(0, 4000)}`;
    let content = text + extras;

    try {
      if (!direct) {
        // Classifier mode: first turn the user's message into a brief, then the coder carries it out.
        const logId = `b${Date.now()}`;
        this.emit({ type: 'phase', text: 'Classifier is improving your prompt…' });
        const improved = await this.improvePrompt({ text, activeFile, selection, attachments, map, think }, signal);
        this.emit({ type: 'message_end', agent: 'orchestrator' });
        if (improved.question) {
          this.emit({ type: 'token', agent: 'orchestrator', kind: 'content', text: improved.question });
          this.emit({ type: 'message_end', agent: 'orchestrator' });
          this.turns.push({ user: text, reply: improved.question });
          this.emit({ type: 'brief_log', record: { id: logId, at: Date.now(), user: text, question: improved.question } });
          this.emit({ type: 'done', ms: Date.now() - startedAt });
          return;
        }
        let briefText = improved.text;
        let edited = false;
        if (review) {
          const r = await this.reviewBrief(briefText);
          if (gen !== this.gen) return;
          if (!r || !r.ok) { this.emit({ type: 'stopped' }); return; }
          edited = r.text.trim() !== briefText.trim();
          briefText = r.text.trim() || briefText;
        }
        this.emit({ type: 'brief', text: briefText, edited });
        this.emit({ type: 'brief_log', record: { id: logId, at: Date.now(), user: text, context: { activeFile: activeFile || null, recent: this.turns.slice(-6) }, model_brief: improved.raw, values_added_by_check: improved.added, brief_sent: briefText, edited_by_user: edited } });
        this.briefLogId = logId;
        content = briefText + extras;
      }
      this.messages.push({ role: 'user', content });
      direct = true; // from here on the coder does the work in both modes
      // Two ways to work:
      //   orchestrator mode - the small model plans and briefs the coder (ORCH_TOOLS).
      //   direct mode       - the coder model talks to the user and does the work itself (CODER_TOOLS).
      // "looking" counts orchestrator steps spent only reading or searching since the last hand-off.
      // A small orchestrator model can keep exploring forever, so it is nudged, then made to decide.
      const who = direct ? 'coder' : 'orchestrator';
      const maxSteps = direct ? DIRECT_MAX_STEPS : ORCH_MAX_STEPS;
      const touched = new Set();
      let looking = 0;
      let pushed = false;
      let lastWriteFailed = false;
      let pushedWrite = false;
      let pushedPaste = false;
      let usedTools = false;
      for (let step = 0; step < maxSteps; step++) {
        this.trimHistory();
        const request = { tools: CODER_TOOLS };
        const { msg, usage, refusal } = await this.call(this.messages, CODER_TOOLS, this.deltaHandler(who), signal);
        if (refusal) {
          if (msg.content) this.messages.push(msg);
          this.emit({ type: 'message_end', agent: who });
          this.reportContext(usage);
          this.emit({ type: 'notice', text: `The model declined this request${refusal.category ? ` (${refusal.category})` : ''}. ${refusal.explanation || ''}`.trim() });
          break;
        }
        if (!msg.tool_calls) {
          // Smaller models sometimes write the tool call out as text. Treat that as the real thing.
          const written = textToolCalls(msg.content, request.tools);
          if (written.length) {
            msg.tool_calls = written;
            msg.content = '';
            this.emit({ type: 'retract', agent: who }); // take the raw JSON back out of the chat
          }
        }
        this.messages.push({ ...msg, content: msg.content || '' });
        this.emit({ type: 'message_end', agent: who });
        this.reportContext(usage);
        if (!msg.tool_calls) {
          const said = (msg.content || '').trim();
          // Reported success right after an edit was refused: send it back once.
          if (direct && lastWriteFailed && !pushedWrite) {
            pushedWrite = true;
            this.messages.push({ role: 'user', content: '[System note: your last edit was NOT applied (read the error above), so the file is unchanged. Fix it now with the tools. Do not report success until an edit has been accepted.]' });
            continue;
          }
          // Pasted code into the chat without touching any file: send it back once to make the edit for real.
          if (direct && !usedTools && !pushedPaste && said.includes('```') && said.length > 200) {
            pushedPaste = true;
            this.messages.push({ role: 'user', content: '[System note: you wrote code in the chat, but no file was changed. Make the change now by calling edit_file or write_file (and read_file first if you have not seen the file). Do not paste code into the chat.]' });
            continue;
          }
          // Said "Let me update it" and then stopped: send it back once to actually do it.
          if (!pushed && !said.endsWith('?') && ANNOUNCES.test(said.slice(-320))) {
            pushed = true;
            this.messages.push({ role: 'user', content: `[System note: you said you would do it, but you did not call a tool, so nothing happened. Do it now by calling ${direct ? 'the tools (edit_file, write_file or run_command)' : 'delegate_to_coder or run_command'}. Do not ask for confirmation and do not repeat your explanation.]` });
            continue;
          }
          break;
        }
        usedTools = true;
        for (const tc of msg.tool_calls) {
          const result = await this.runTool(who, tc, (name, args) => (direct ? this.coderTool(name, args, touched, signal) : this.orchTool(name, args, signal)));
          this.messages.push({ role: 'tool', tool_call_id: tc.id, content: direct && result.length > DIRECT_TOOL_CHARS ? `${result.slice(0, DIRECT_TOOL_CHARS)}\n[cut: this is the first part only]` : result });
          if (direct && (tc.function.name === 'edit_file' || tc.function.name === 'write_file')) lastWriteFailed = result.startsWith('Error:');
        }
        if (!direct) {
          if (msg.tool_calls.some((tc) => tc.function.name === 'delegate_to_coder')) looking = 0;
          else looking++;
          if (looking >= ORCH_NUDGE_AT) {
            const last = this.messages[this.messages.length - 1];
            last.content += looking >= ORCH_LOOK_LIMIT
              ? '\n\n[System note: you have explored enough. Your next step must be either a delegate_to_coder call with a clear brief, or a direct answer to the user. The coder can read and search files itself.]'
              : '\n\n[System note: you have looked at several files already. If the user asked for a change, call delegate_to_coder now and name the most likely files; the coder can read and search for anything else it needs.]';
          }
        }
        if (step === maxSteps - 1) this.emit({ type: 'notice', text: 'Stopped: the assistant reached its step limit for one request. Send another message to continue.' });
      }
      const lastReply = [...this.messages].reverse().find((m) => m.role === 'assistant' && m.content);
      this.turns.push({ user: text, reply: lastReply ? lastReply.content : '' });
      if (this.turns.length > 12) this.turns.shift();
      if (this.briefLogId) {
        this.emit({ type: 'brief_log', record: { id: this.briefLogId, outcome: { files_changed: [...touched], seconds: Math.round((Date.now() - startedAt) / 1000) } } });
        this.briefLogId = null;
      }
      this.emit({ type: 'done', ms: Date.now() - startedAt });
    } catch (err) {
      // If the chat was switched or reset while this ran, its ending belongs to the old chat: say nothing.
      if (gen !== this.gen) return;
      if (signal.aborted) this.emit({ type: 'stopped' });
      else this.emit({ type: 'error', message: friendlyError(err) });
    } finally {
      if (gen === this.gen) this.busy = false;
    }
  }

  // ----- orchestrator: improve the user's prompt into a brief for the coder -----

  // One call to the classifier model, no tools. Returns either { question } or { text, raw, added }.
  async improvePrompt({ text, activeFile, selection, attachments, map, think }, signal) {
    const input = buildInput({ text, turns: this.turns, map, rules: this.rules, activeFile, selection, attachments });
    const ask = async (extra) => {
      const { msg } = await streamChat(ENDPOINTS.orchestrator, {
        messages: [{ role: 'system', content: IMPROVER_SYSTEM }, { role: 'user', content: input + extra }],
        temperature: 0.3,
        max_tokens: 1400,
        response_format: { type: 'json_schema', json_schema: { name: 'brief', schema: BRIEF_SCHEMA, strict: true } },
        chat_template_kwargs: { enable_thinking: !!think },
      }, (d) => { if (d.kind === 'reasoning') this.emit({ type: 'token', agent: 'orchestrator', ...d }); }, signal);
      return parseBrief(msg.content);
    };
    const usable = (b) => b && (b.goal || b.question);
    let brief = await ask('');
    if (!usable(brief)) brief = await ask(NL2 + 'Reply with the JSON object only.');
    // If the model still gave nothing usable, the coder gets the user's own words (added by renderBrief).
    if (!usable(brief)) brief = { question: '', goal: '', exact_values: [], files: [], steps: [], done_when: '' };
    if (brief.question && !brief.steps.length) return { question: brief.question, raw: brief };
    brief.question = '';
    const added = enforceValues(brief, text); // code-level guarantee: no exact value is lost
    return { text: renderBrief(brief, text), raw: brief, added };
  }

  async orchTool(name, args, signal) {
    switch (name) {
      case 'list_dir': return this.toolList(args);
      case 'search': return this.toolSearch(args);
      case 'read_file': {
        const { text } = await this.current(args.path);
        const lines = text.split(/\r?\n/);
        const start = Math.max(1, parseInt(args.start_line, 10) || 1);
        const end = Math.min(lines.length, parseInt(args.end_line, 10) || start + 249);
        let out = lines.slice(start - 1, end).map((l, i) => `${start + i}\t${l}`).join('\n');
        if (out.length > 10000) out = out.slice(0, 10000) + '\n[output cut: read a smaller line range]';
        return `${args.path} (lines ${start}-${end} of ${lines.length})\n${out}`;
      }
      case 'run_command': {
        const ok = await this.approve(args.command);
        if (!ok) return 'The user declined to run this command.';
        return runCommand(args.command, this.ws.root, signal, this.emit);
      }
      case 'delegate_to_coder': return this.runCoder(args, signal);
      default: throw new Error(`Unknown tool: ${name}`);
    }
  }

  // ----- context: how full the classifier's memory is, and compacting it -----

  // Rough size of the conversation in tokens, used until the server reports a real figure.
  estimateTokens() {
    const chars = this.messages.reduce((n, m) => n + (m.content || '').length + JSON.stringify(m.tool_calls || '').length, 0);
    return Math.round(chars / 3.3) + 1300; // plus the tool descriptions sent with every request
  }
  contextInfo() {
    return { used: Math.min(this.contextUsed || this.estimateTokens(), this.contextLimit()), limit: this.contextLimit(), spend: this.backend ? { ...this.spend } : null, turns: this.messages.filter((m) => m.role === 'user').length };
  }
  reportContext(usage) {
    this.contextUsed = usage && usage.inputTotal ? usage.inputTotal + (usage.output || 0) : this.estimateTokens();
    this.emit({ type: 'context', ...this.contextInfo() });
  }

  // Replace the conversation with a summary of it, so a long chat can keep going.
  async compact(signal) {
    this.dropUnfinishedTurn();
    if (this.messages.length < 3) return false;
    let convo = this.messages.slice(1).map((m) => {
      if (m.role === 'user') return 'USER: ' + m.content;
      if (m.role === 'tool') return 'TOOL RESULT: ' + String(m.content).slice(0, 400);
      const calls = (m.tool_calls || []).map((tc) => '[called ' + tc.function.name + ' ' + String(tc.function.arguments).slice(0, 300) + ']').join(' ');
      return ('ASSISTANT: ' + (m.content || '') + ' ' + calls).trim();
    }).join(NL2);
    if (convo.length > 60000) convo = '[earlier part left out]' + NL2 + convo.slice(-60000);
    const summaryMessages = [{ role: 'system', content: COMPACT_SYSTEM }, { role: 'user', content: convo }];
    // Summarised by whichever model is doing the work: the cloud model, or the local coder. (The local
    // orchestrator has a small context, sized for rewriting one prompt, and cannot hold a long chat.)
    const { msg } = await this.call(summaryMessages, null, () => {}, signal);
    const summary = (msg.content || '').trim();
    if (!summary) throw new Error('The model returned an empty summary.');
    this.messages = [
      this.messages[0],
      { role: 'user', content: '[Summary of our conversation so far. The full text was removed to save space.]' + NL2 + summary },
      { role: 'assistant', content: 'Understood. I will continue from this summary.' },
    ];
    this.contextUsed = 0;
    this.emit({ type: 'context', ...this.contextInfo() });
    return true;
  }

  // Keep the classifier inside its context window by blanking the oldest tool output first.
  trimHistory() {
    const size = () => this.messages.reduce((n, m) => n + (m.content || '').length + JSON.stringify(m.tool_calls || '').length, 0);
    for (let i = 1; i < this.messages.length - 2 && size() > this.historyChars(); i++) {
      const m = this.messages[i];
      if (m.role === 'tool' && m.content.length > 200) m.content = '[older tool output removed to save context]';
    }
  }

  // ----- coder -----

  async runCoder(args, signal) {
    const task = String(args.task || '').trim();
    if (!task) throw new Error('delegate_to_coder needs a task');
    const files = Array.isArray(args.files) ? args.files.filter((f) => typeof f === 'string') : [];
    this.emit({ type: 'coder_start', task, files });

    let budget = CODER_FILE_CHARS;
    let fileText = '';
    for (const f of files) {
      try {
        const { key, text, exists } = await this.current(f);
        if (!exists) { fileText += `\n--- ${f} (does not exist yet)\n`; continue; }
        const body = text.length > budget ? text.slice(0, budget) + '\n[file cut: use read_file for the rest]' : text;
        budget = Math.max(0, budget - body.length);
        fileText += `\n--- ${key}\n${body}\n`;
      } catch (e) {
        fileText += `\n--- ${f} (could not be read: ${e.message})\n`;
      }
    }

    // A small orchestrator tends to write vague briefs ("use the correct URL") and drop the actual values.
    // So the coder always also gets the user's recent messages word for word.
    const said = this.messages
      .filter((m) => m.role === 'user' && !String(m.content).startsWith('[S'))
      .slice(-4)
      .map((m) => { const c = String(m.content); const cutAt = c.indexOf(NL2 + '['); return '- ' + (cutAt >= 0 ? c.slice(0, cutAt) : c).trim().slice(0, 1500); })
      .join(LF1);
    const coderBrief = [
      '# Task',
      task,
      '',
      '# What the user said, word for word (most recent last)',
      'Exact values given here (URLs, IDs, names, numbers) must be used exactly as written. If the task above is vaguer than these messages, follow these messages.',
      said || '(nothing)',
      '',
      '# Files' + (fileText || LF1 + '(none provided)'),
    ].join(LF1);
    const messages = [
      { role: 'system', content: CODER_SYSTEM + ENV_BLOCK + rulesBlock(this.rules) },
      { role: 'user', content: `# Task\n${task}\n\n# Files${fileText || '\n(none provided)'}` },
    ];
    const touched = new Set();
    let summary = '';
    let failures = 0;        // tool calls that failed during this run
    let lastWriteFailed = false; // the most recent edit/write attempt was refused
    let pushedCoder = false;

    for (let step = 0; step < CODER_MAX_STEPS; step++) {
      const { msg } = await streamChat(ENDPOINTS.coder, { messages, tools: CODER_TOOLS, temperature: 0.15 },
        this.deltaHandler('coder'), signal);
      messages.push({ ...msg, content: msg.content || '' });
      this.emit({ type: 'message_end', agent: 'coder' });
      if (!msg.tool_calls) {
        // The coder sometimes reports success right after its edits were refused. Send it back once.
        if (lastWriteFailed && !pushedCoder) {
          pushedCoder = true;
          messages.push({ role: 'user', content: 'Your last edit was NOT applied (read the error above). The file is unchanged. Fix it now with the tools: read the file if needed, then edit it correctly. Do not report success until an edit has been accepted.' });
          continue;
        }
        summary = msg.content;
        break;
      }
      for (const tc of msg.tool_calls) {
        const result = await this.runTool('coder', tc, (name, a) => this.coderTool(name, a, touched, signal));
        const wasWrite = tc.function.name === 'edit_file' || tc.function.name === 'write_file';
        if (result.startsWith('Error:')) { failures++; if (wasWrite) lastWriteFailed = true; } else if (wasWrite) lastWriteFailed = false;
        messages.push({ role: 'tool', tool_call_id: tc.id, content: result });
      }
      if (step === CODER_MAX_STEPS - 1) summary = 'The coder reached its step limit before finishing.';
    }

    const changed = [...touched].filter((p) => this.pending.has(p));
    this.emit({ type: 'coder_end', changed });
    const failNote = failures ? ' ' + failures + ' of its tool calls failed.' : '';
    if (!changed.length) {
      return ['RESULT: THE CODER CHANGED NO FILES.' + failNote, 'Nothing in the project is different. Ignore any claim of success in the coder summary below.', 'Tell the user plainly that nothing was changed. Then call delegate_to_coder again with a more exact brief that quotes the exact values to use and names what to replace.', 'Coder summary: ' + (summary || '(no summary given)')].join(LF1);
    }
    return ['Coder finished.' + failNote, 'Files changed and saved: ' + changed.join(', '), 'Coder summary: ' + (summary || '(no summary given)')].join(LF1);
  }

  async coderTool(name, args, touched, signal) {
    switch (name) {
      case 'run_command': {
        const ok = await this.approve(args.command);
        if (!ok) return 'The user declined to run this command. Finish without it.';
        return runCommand(args.command, this.ws.root, signal, this.emit);
      }
      case 'list_dir': return this.toolList(args);
      case 'search': return this.toolSearch(args);
      case 'read_file': {
        const { text, exists } = await this.current(args.path);
        if (!exists) return `${args.path} does not exist.`;
        return text.length > 40000 ? text.slice(0, 40000) + '\n[file cut at 40000 characters]' : text;
      }
      case 'write_file': {
        const key = this.ws.rel(this.ws.abs(args.path));
        let content = String(args.content ?? '');
        // Rewriting a file keeps the line endings it already had (models write plain line feeds).
        if (await this.ws.exists(key)) {
          let had = '';
          try { had = await this.ws.readText(key); } catch { had = ''; }
          if (had.includes('\r\n') && !content.includes('\r\n')) content = content.replace(/\n/g, '\r\n');
        }
        await this.writeChange(key, content);
        touched.add(key);
        return `Wrote ${key} (${String(args.content ?? '').split('\n').length} lines).`;
      }
      case 'edit_file': {
        const { key, text, exists } = await this.current(args.path);
        if (!exists) throw new Error(`The edit was NOT applied: ${args.path} does not exist. Use write_file to create it.`);
        const crlf = text.includes('\r\n');
        const body = text.replace(/\r\n/g, '\n');
        const oldS = String(args.old_string ?? '').replace(/\r\n/g, '\n');
        const newS = String(args.new_string ?? '').replace(/\r\n/g, '\n');
        if (!oldS) throw new Error('The edit was NOT applied: old_string is empty. Provide the exact text to replace.');
        const count = body.split(oldS).length - 1;
        if (count === 0) throw new Error(`The edit was NOT applied: old_string was not found in ${key}. It must match the file exactly, including indentation. Call read_file on ${key} and copy the text exactly.`);
        if (count > 1 && !args.replace_all) throw new Error(`The edit was NOT applied: old_string appears ${count} times in ${key}. Call edit_file again with replace_all set to true to change all ${count}, or include more surrounding lines to pick one.`);
        let next = args.replace_all ? body.split(oldS).join(newS) : body.replace(oldS, () => newS);
        if (crlf) next = next.replace(/\n/g, '\r\n');
        await this.writeChange(key, next);
        touched.add(key);
        return args.replace_all && count > 1 ? `Edited ${key}: replaced all ${count} occurrences.` : `Edited ${key}.`;
      }
      default: throw new Error(`Unknown tool: ${name}`);
    }
  }

  // Parse arguments, run one tool call, and report it to the UI. Errors go back to the model as text.
  async runTool(agent, tc, impl) {
    const name = tc.function.name;
    let args = {};
    let result;
    let ok = true;
    try {
      args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
    } catch {
      this.emit({ type: 'tool', agent, id: tc.id, name, args: {}, ok: false, phase: 'end' });
      return 'The tool arguments were not valid JSON. Call the tool again with valid JSON arguments.';
    }
    const bad = invalidArgs(name, args);
    if (bad) {
      this.emit({ type: 'tool', agent, id: tc.id, name, args: brief(args), ok: false, note: bad, phase: 'end' });
      return `Error: ${bad} Call the tool again with complete arguments.`;
    }
    if (name !== 'delegate_to_coder') this.emit({ type: 'tool', agent, id: tc.id, name, args: brief(args), phase: 'start' });
    try {
      result = await impl(name, args);
    } catch (err) {
      if (err.name === 'AbortError' || this.abort?.signal.aborted) throw err;
      ok = false;
      result = `Error: ${err.message}`;
    }
    if (name !== 'delegate_to_coder') this.emit({ type: 'tool', agent, id: tc.id, name, args: brief(args), ok, note: ok ? undefined : String(result).slice(0, 320), phase: 'end' });
    return String(result);
  }
}

// Small argument summary for the UI (never the full file contents).
function brief(args) {
  const out = {};
  for (const k of ['path', 'query', 'command', 'start_line', 'end_line']) if (args[k] !== undefined) out[k] = args[k];
  return out;
}

// Run a command in the project folder, streaming its output so the terminal panel can show it live.
let commandSeq = 0;
function runCommand(command, cwd, signal, emit = () => {}) {
  const id = ++commandSeq;
  emit({ type: 'cmd', phase: 'start', id, command });
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    let timedOut = false;
    let child;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      const status = timedOut ? 'timed out after 2 minutes and was stopped' : signal?.aborted ? 'stopped' : 'exit code ' + code;
      emit({ type: 'cmd', phase: 'end', id, code, status });
      let text = out.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').trim();
      if (text.length > 8000) text = text.slice(0, 3000) + NL2 + '[... output cut ...]' + NL2 + text.slice(-5000);
      resolve(status + String.fromCharCode(10) + (text || '(no output)'));
    };
    // The command runs under a shell, so stopping it means stopping the whole process tree.
    const kill = () => {
      if (!child || !child.pid) return;
      if (process.platform === 'win32') exec('taskkill /pid ' + child.pid + ' /T /F', { windowsHide: true }, () => {});
      else {
        // The shell and everything it started; if it ignores the polite request, insist.
        const pid = child.pid;
        try { process.kill(-pid, 'SIGTERM'); } catch { child.kill(); }
        setTimeout(() => { if (!settled) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } } }, 3000).unref();
      }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, 120000);
    try {
      const env = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' };
      child = process.platform === 'win32'
        ? spawn(command, { cwd, shell: true, windowsHide: true, env })
        : spawn(/\/(bash|zsh|sh|dash|ksh)$/.test(process.env.SHELL || '') ? process.env.SHELL : '/bin/sh', ['-lc', command], { cwd, detached: true, env }); // other shells (fish, tcsh) do not take these options
    } catch (err) {
      out = String(err.message || err);
      return finish(-1);
    }
    const onData = (d) => {
      const text = d.toString();
      out += text;
      if (out.length > 400000) out = out.slice(-200000);
      emit({ type: 'cmd', phase: 'data', id, text });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => { out += String(err.message || err); finish(-1); });
    child.on('close', (code) => finish(code));
    if (signal?.aborted) kill(); else signal?.addEventListener('abort', kill, { once: true });
  });
}

function friendlyError(err) {
  const m = String(err?.message || err);
  if (/returned 503/.test(m) && /Loading model/i.test(m)) {
    return 'That model is still loading into memory. Try again in a few seconds, once its dot at the bottom is green.';
  }
  if (/fetch failed|ECONNREFUSED/i.test(m) || err?.cause?.code === 'ECONNREFUSED') {
    return 'Could not reach a model. Check the model status at the top of the assistant panel; a model may still be loading or downloading.';
  }
  // "terminated" / "other side closed" is what the HTTP client reports when a model server
  // dies or is closed in the middle of an answer.
  if (/terminated|other side closed|ECONNRESET|socket hang up/i.test(m) || /ECONNRESET|UND_ERR_SOCKET/.test(String(err?.cause?.code))) {
    return 'A model stopped while it was answering. TGTHR restarts it automatically; send your message again once the model dots at the bottom are green.';
  }
  return m;
}

async function health() {
  const check = async (base) => {
    try {
      const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) });
      return r.ok;
    } catch { return false; }
  };
  const [orchestrator, coder, autocomplete] = await Promise.all([
    check(ENDPOINTS.orchestrator), check(ENDPOINTS.coder), check(ENDPOINTS.autocomplete),
  ]);
  return { orchestrator, coder, autocomplete };
}

// Inline autocomplete: fill-in-the-middle from a small dedicated model.
// A newer request cancels the one before it, so typing never queues up work.
let completeAbort = null;
async function complete({ prefix, suffix }) {
  completeAbort?.abort();
  const ac = (completeAbort = new AbortController());
  try {
    const res = await fetch(`${ENDPOINTS.autocomplete}/infill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input_prefix: String(prefix || ''),
        input_suffix: String(suffix || ''),
        n_predict: 64,
        temperature: 0.1,
        top_k: 40,
        top_p: 0.9,
        t_max_predict_ms: 2500,
        cache_prompt: true,
        stream: false,
      }),
      signal: AbortSignal.any([ac.signal, AbortSignal.timeout(6000)]),
    });
    if (!res.ok) return '';
    const j = await res.json();
    return typeof j.content === 'string' ? j.content : '';
  } catch {
    return '';
  }
}

// Inline edit (Ctrl+K): rewrite one selection with the coder model, streaming the replacement.
async function inlineEdit({ path: file, before, selected, after, instruction }, onText, signal, backend = null) {
  const user = ['File: ' + file, '', 'Code before the selection:', String(before || '').slice(-3000), '', '<selection>', selected || '', '</selection>', '', 'Code after the selection:', String(after || '').slice(0, 1500), '', 'Instruction: ' + instruction].join(LF1);
  const { msg, usage } = await runChat(backend, [{ role: 'system', content: INLINE_SYSTEM }, { role: 'user', content: user }], null,
    (d) => { if (d.kind === 'content') onText(d.text); }, signal, { temperature: 0.1 });
  return { text: msg.content, usage };
}

// Called when the model tier changes: smaller models have smaller memories, and the small tier
// has no separate orchestrator model (the coder writes the improved prompts too).
function configure({ contextTokens, orchestratorUrl }) {
  if (contextTokens) {
    ORCH_CONTEXT_TOKENS = contextTokens;
    ORCH_HISTORY_CHARS = Math.round(contextTokens * 1.8);
  }
  if (orchestratorUrl && !process.env.SPARK_ORCHESTRATOR_URL) ENDPOINTS.orchestrator = orchestratorUrl;
}

module.exports = { Agent, health, complete, inlineEdit, friendlyError, configure, runChat, ENDPOINTS, RULES_FILES };

function lineDelta(before, after) {
  const count = new Map();
  // A final line break ends the last line; it is not an extra empty one.
  const lines = (t) => (t ? t.replace(/\r?\n$/, '').split('\n') : []);
  const a = lines(before);
  const b = lines(after);
  for (const l of a) count.set(l, (count.get(l) || 0) + 1);
  let added = 0;
  for (const l of b) { const n = count.get(l) || 0; if (n > 0) count.set(l, n - 1); else added++; }
  let removed = 0;
  for (const n of count.values()) removed += n;
  return [added, removed];
}
module.exports.lineDelta = lineDelta;
