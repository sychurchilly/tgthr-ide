// A stand-in ACP agent for testing TGTHR's client: speaks JSON-RPC, one message per line.
const path = require('path');
let buf = '';
let nextId = 1000;
const waiting = new Map();
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const ask = (method, params) => new Promise((resolve, reject) => { const id = nextId++; waiting.set(id, { resolve, reject }); out({ id, method, params }); });
const update = (sessionId, u) => out({ method: 'session/update', params: { sessionId, update: u } });
let signedIn = process.env.MOCK_SIGNED_OUT !== '1';
console.log('Mock agent starting (this banner line is not JSON)');

// What can be chosen: two models, and the bigger one has more thinking levels.
let model = 'small';
let level = 'low';
let mode = 'default';
const levelsOf = () => (model === 'big' ? ['default', 'low', 'medium', 'high', 'xhigh'] : ['default', 'low', 'medium']);
const options = () => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'default', name: 'Default (recommended)', description: 'Small' }, { value: 'small', name: 'Small', description: 'Quick' }, { value: 'big', name: 'Big', description: 'Careful' }] },
  { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: level, options: levelsOf().map((v) => ({ value: v, name: v })) },
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'default', name: 'Manual' }, { value: 'acceptEdits', name: 'Accept edits' }, { value: 'auto', name: 'Auto' }] },
];

async function handle(msg) {
  if (msg.method === 'initialize') { if (process.env.MOCK_SLOW_START) await new Promise((r) => setTimeout(r, Number(process.env.MOCK_SLOW_START))); return out({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'login', name: 'Log in', type: 'terminal' }] } }); }
  if (msg.method === 'session/new') {
    if (!signedIn) return out({ id: msg.id, error: { code: -32000, message: 'Authentication required' } });
    return out({ id: msg.id, result: { sessionId: 's1', configOptions: options() } });
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params.configId === 'model') { model = msg.params.value; if (!levelsOf().includes(level)) level = 'low'; }
    if (msg.params.configId === 'effort') level = msg.params.value;
    if (msg.params.configId === 'mode') mode = msg.params.value;
    return out({ id: msg.id, result: { configOptions: options() } });
  }
  if (msg.method === 'session/prompt') {
    const s = msg.params.sessionId;
    const cwd = process.cwd();
    const file = path.join(cwd, process.env.MOCK_FILE || 'notes.txt');
    update(s, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'I should read notes.txt first. ' } });
    update(s, { sessionUpdate: 'plan', entries: [{ content: 'Read notes.txt', priority: 'high', status: 'in_progress' }, { content: 'Add a line', priority: 'medium', status: 'pending' }] });
    update(s, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read notes.txt', kind: 'read', status: 'in_progress', locations: [{ path: file }] });
    const r = await ask('fs/read_text_file', { sessionId: s, path: file });
    if (process.env.MOCK_PAUSE) await new Promise((res) => setTimeout(res, Number(process.env.MOCK_PAUSE)));
    update(s, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
    let outside = 'allowed';
    try { await ask('fs/read_text_file', { sessionId: s, path: path.join(cwd, '..', 'secret.txt') }); } catch (e) { outside = 'refused'; }
    update(s, { sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Edit notes.txt', kind: 'edit', status: 'pending', locations: [{ path: file }] });
    const perm = await ask('session/request_permission', { sessionId: s, toolCall: { toolCallId: 't2', title: 'Edit notes.txt', kind: 'edit', locations: [{ path: file }] }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] });
    const allowed = perm.outcome && perm.outcome.optionId === 'yes';
    if (allowed) {
      const next = r.content + 'added by the agent\n';
      await ask('fs/write_text_file', { sessionId: s, path: file, content: next });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'completed', content: [{ type: 'diff', path: file, oldText: r.content, newText: next }] });
    } else update(s, { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed' });
    update(s, { sessionUpdate: 'plan', entries: [{ content: 'Read notes.txt', priority: 'high', status: 'completed' }, { content: 'Add a line', priority: 'medium', status: allowed ? 'completed' : 'pending' }] });
    if (process.env.MOCK_CLAUDE) {
      // Claude: a description arrives as text before anything runs, it asks first, and the output comes with the result.
      const cmd = `cd ${cwd} && npm test 2>&1 | tail -40`;
      update(s, { sessionUpdate: 'tool_call', toolCallId: 'c1', title: cmd, kind: 'execute', status: 'pending', rawInput: { command: cmd, description: 'Run the test suite' }, content: [{ type: 'content', content: { type: 'text', text: 'Run the test suite' } }] });
      const answer = await ask('session/request_permission', { sessionId: s, toolCall: { toolCallId: 'c1', title: 'npm test 2>&1 | tail -40', kind: 'execute' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] });
      if (answer.outcome && answer.outcome.optionId === 'yes') update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '```console\nTests  3062 passed (3062)\n```' } }] });
      else update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'failed' });
      update(s, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First thought.' } });
      update(s, { sessionUpdate: 'tool_call', toolCallId: 'c2', title: 'TodoList', kind: 'other', status: 'completed' });
      update(s, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second thought.' } });
    }
    if (process.env.MOCK_KIMI) {
      // Kimi: a tool opens with only its name, its details arrive in many small pieces, then it is named properly.
      const args = JSON.stringify({ command: 'npm run build', timeout: 120 });
      update(s, { sessionUpdate: 'tool_call', toolCallId: 'k1', title: 'Bash', kind: 'execute', status: 'pending', content: [{ type: 'content', content: { type: 'text', text: '' } }] });
      for (let i = 4; i <= args.length; i += 4) update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'k1', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: args.slice(0, i) } }] });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'k1', title: 'Build the site', kind: 'execute', status: 'in_progress', rawInput: { command: 'npm run build', timeout: 120 }, content: [{ type: 'content', content: { type: 'text', text: args } }] });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'k1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'built ok' } }], rawOutput: 'built ok' });
      const fargs = JSON.stringify({ file_path: file });
      update(s, { sessionUpdate: 'tool_call', toolCallId: 'k2', title: 'Read', kind: 'read', status: 'pending', content: [{ type: 'content', content: { type: 'text', text: '' } }] });
      for (let i = 5; i <= fargs.length; i += 5) update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'k2', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: fargs.slice(0, i) } }] });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'k2', title: 'Read', kind: 'read', status: 'in_progress', rawInput: { file_path: file }, locations: [{ path: file }] });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'k2', status: 'completed' });
      update(s, { sessionUpdate: 'tool_call', toolCallId: 'k3', title: 'Grep', kind: 'read', status: 'pending' });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'k3', title: 'Grep', kind: 'read', status: 'in_progress', rawInput: { pattern: 'darkMode' } });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'k3', status: 'completed' });
    }
    if (process.env.MOCK_KIMI_ASK) {
      // Kimi asks with only the tool's name; the command is in the details it has been sending as text.
      const args = JSON.stringify({ command: 'which node; which npm', timeout: 60 });
      update(s, { sessionUpdate: 'tool_call', toolCallId: 'a1', title: 'Bash', kind: 'execute', status: 'pending', content: [{ type: 'content', content: { type: 'text', text: '' } }] });
      for (let i = 6; i < args.length; i += 6) update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'a1', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: args.slice(0, i) } }] });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'a1', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: args } }] });
      await ask('session/request_permission', { sessionId: s, toolCall: { toolCallId: 'a1', title: 'Bash', content: [{ type: 'content', content: { type: 'text', text: 'Requesting approval to run command' } }] }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'a1', title: 'Check the tools', kind: 'execute', status: 'in_progress', rawInput: { command: 'which node; which npm', timeout: 60 } });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'a1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '/usr/bin/node' } }] });
      // Writing a long file: its contents arrive in hundreds of small pieces before the file is named.
      const big = JSON.stringify({ file_path: path.join(cwd, 'index.html'), content: 'x'.repeat(4000) });
      update(s, { sessionUpdate: 'tool_call', toolCallId: 'a2', title: 'Write', kind: 'edit', status: 'pending', content: [{ type: 'content', content: { type: 'text', text: '' } }] });
      for (let i = 20; i < big.length; i += 20) update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'a2', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: big.slice(0, i) } }] });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'a2', title: 'Write', kind: 'edit', status: 'in_progress', rawInput: { file_path: path.join(cwd, 'index.html'), content: 'x' } });
      require('fs').writeFileSync(path.join(cwd, 'index.html'), '<h1>snake</h1>\n');
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'a2', status: 'completed' });
    }
    if (process.env.MOCK_LEFTOVERS) {
      // A browser test run by a command leaves a profile folder full of files, many of them not text.
      const fsx = require('fs');
      update(s, { sessionUpdate: 'tool_call', toolCallId: 'b1', title: 'run browser test', kind: 'execute', status: 'in_progress', rawInput: { command: 'run browser test' } });
      const prof = path.join(cwd, '.chrome-test-profile', 'Default');
      fsx.mkdirSync(prof, { recursive: true });
      for (let i = 0; i < 60; i++) fsx.writeFileSync(path.join(prof, `cache_${i}.bin`), Buffer.from([0, 1, 2, 0xff, 0xfe, i]));
      const gen = path.join(cwd, 'generated');
      fsx.mkdirSync(gen);
      for (let i = 0; i < 50; i++) fsx.writeFileSync(path.join(gen, `word_${i}.txt`), 'text\n');
      fsx.writeFileSync(path.join(cwd, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0xff]));
      fsx.writeFileSync(path.join(cwd, 'made-by-command.txt'), 'hello\n');
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 'b1', status: 'completed' });
    }
    if (process.env.MOCK_COMMAND_LIVE) {
      // Codex's way: the title is the command, output comes in pieces while it runs, the exit code at the end.
      update(s, { sessionUpdate: 'tool_call', toolCallId: 't4', title: process.env.MOCK_COMMAND_LIVE, kind: 'execute', status: 'in_progress', rawInput: { command: process.env.MOCK_COMMAND_LIVE, cwd } });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 't4', _meta: { terminal_output_delta: { terminal_id: 't4', data: 'installing\n' } } });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 't4', _meta: { terminal_output_delta: { terminal_id: 't4', data: 'added 3 packages' } } });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 't4', status: 'failed', _meta: { terminal_exit: { terminal_id: 't4', exit_code: 2, signal: null } } });
    }
    if (process.env.MOCK_COMMAND) {
      update(s, { sessionUpdate: 'tool_call', toolCallId: 't3', title: 'Terminal', kind: 'execute', status: 'pending', rawInput: {} });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 't3', status: 'in_progress', rawInput: { command: process.env.MOCK_COMMAND, description: 'Run the tests' } });
      update(s, { sessionUpdate: 'tool_call_update', toolCallId: 't3', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '```console\n2 passed\n```' } }] });
    }
    update(s, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Done. Outside read was ${outside}.` } });
    return out({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
  if (msg.id !== undefined && msg.method) out({ id: msg.id, error: { code: -32601, message: 'unknown' } });
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === undefined) { const w = waiting.get(msg.id); if (w) { waiting.delete(msg.id); if (msg.error) w.reject(new Error(msg.error.message)); else w.resolve(msg.result); } continue; }
    handle(msg).catch((e) => process.stderr.write(String(e) + '\n'));
  }
});
