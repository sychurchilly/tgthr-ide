// Regression checks from the pre-release audit. Run with: npm test
// They use a stand-in agent (tests/mock-agent.js), so no account or internet is needed.
const fs = require('fs');
const path = require('path');
const os = require('os');
const root = path.join(__dirname, '..');
const acp = require(path.join(root, 'acp.js'));
const { Agent } = require(path.join(root, 'agent.js'));
const { Workspace } = require(path.join(root, 'workspace.js'));

const results = [];
const check = (name, ok, detail = '') => { results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
const mock = path.join(__dirname, 'mock-agent.js');
acp.AGENTS.kimi.needs = ['node'];
acp.AGENTS.kimi.command = () => ({ cmd: 'node', args: [mock] });
acp.configure({ agentsDir: path.join(os.tmpdir(), 'spark-no-agents'), runtime: process.execPath, npmCli: '' });

const newAgent = (dir, allow = true) => {
  const events = [];
  const ws = new Workspace(dir);
  const agent = new Agent(ws, { emit: (e) => events.push(e), approve: async () => allow, reviewBrief: async () => ({ ok: true, text: '' }) });
  return { ws, agent, events };
};
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `spark-${name}-`));

(async () => {
  // 1. A project with more than 800 files: files beyond the limit are not listed as the agent's.
  {
    const dir = tmp('big');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'first line\n');
    for (let d = 0; d < 12; d++) { fs.mkdirSync(path.join(dir, `d${d}`)); for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(dir, `d${d}`, `f${i}.txt`), `file ${d}/${i}\n`); }
    const { agent } = newAgent(dir);
    process.env.MOCK_FILE = 'notes.txt';
    acp.disposeAll();
    await agent.sendExternal({ text: 'x', checkpointId: 1 }, acp.getAgent('kimi', dir, 't'));
    const pending = agent.listChanges().map((c) => c.path);
    check('1,200-file project: only the file the agent changed is listed', pending.length === 1 && pending[0] === 'notes.txt', `listed ${pending.length}`);
    await agent.undoChange(null, true);
    const left = fs.readdirSync(dir).length + fs.readdirSync(path.join(dir, 'd11')).length;
    check('1,200-file project: Undo all deletes nothing', left === 13 + 100, `entries ${left}`);
    acp.disposeAll();
  }

  // 2. An existing file inside a skipped folder (build/) is restored by Undo, not deleted.
  {
    const dir = tmp('skip');
    fs.mkdirSync(path.join(dir, 'build'));
    fs.writeFileSync(path.join(dir, 'build', 'notes.txt'), 'original text\n');
    const { agent } = newAgent(dir);
    process.env.MOCK_FILE = 'build/notes.txt';
    acp.disposeAll();
    await agent.sendExternal({ text: 'x', checkpointId: 1 }, acp.getAgent('kimi', dir, 't'));
    const c = agent.listChanges();
    check('file in build/: tracked as an edit, not a new file', c.length === 1 && c[0].isNew === false, JSON.stringify(c));
    await agent.undoChange(null, true);
    const f = path.join(dir, 'build', 'notes.txt');
    check('file in build/: Undo restores it', fs.existsSync(f) && fs.readFileSync(f, 'utf8') === 'original text\n');
    acp.disposeAll();
    delete process.env.MOCK_FILE;
  }

  // 2b. A command run by a plan's agent is shown like any other: named in the chat and typed into Output.
  {
    const dir = tmp('cmd');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'first line\n');
    const { agent, events } = newAgent(dir);
    acp.disposeAll();
    process.env.MOCK_COMMAND = 'npm test';
    await agent.sendExternal({ text: 'x', checkpointId: 1 }, acp.getAgent('kimi', dir, 't'));
    delete process.env.MOCK_COMMAND;
    const tool = events.find((e) => e.type === 'tool' && e.name === 'run_command' && e.phase === 'start');
    check('plan command: the chat names the command, not just "Terminal"', !!tool && tool.args.command === 'npm test', tool ? JSON.stringify(tool.args) : 'no tool event');
    const cmds = events.filter((e) => e.type === 'cmd');
    const start = cmds.find((e) => e.phase === 'start');
    const out = cmds.filter((e) => e.phase === 'data').map((e) => e.text).join('');
    const end = cmds.find((e) => e.phase === 'end');
    check('plan command: typed into the Output panel with what it printed', !!start && start.command === 'npm test' && out === '2 passed\n' && !!end && end.code === 0, JSON.stringify(cmds).slice(0, 200));
    check('plan command: start, output, end arrive in that order', /^start,(data,)+end$/.test(cmds.map((e) => e.phase).join(',')), cmds.map((e) => e.phase).join(','));
    acp.disposeAll();
  }

  // 2c. Output sent in pieces while a command runs (ChatGPT / Codex's way), with the command's own exit code.
  {
    const dir = tmp('cmdlive');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'first line\n');
    const { agent, events } = newAgent(dir);
    acp.disposeAll();
    process.env.MOCK_COMMAND_LIVE = 'npm install';
    const live = acp.getAgent('kimi', dir, 't');
    await agent.sendExternal({ text: 'x', checkpointId: 1 }, live);
    delete process.env.MOCK_COMMAND_LIVE;
    const cmds = events.filter((e) => e.type === 'cmd');
    const out = cmds.filter((e) => e.phase === 'data').map((e) => e.text).join('');
    const end = cmds.find((e) => e.phase === 'end');
    check('plan command, live output: every piece reaches the Output panel', cmds[0] && cmds[0].command === 'npm install' && out === 'installing\nadded 3 packages\n', JSON.stringify(out));
    check('plan command, live output: the command\'s own exit code is shown', !!end && end.code === 2 && end.status === 'exit code 2', JSON.stringify(end));
    check('plans work like other models: edits go in, commands ask', live.options.mode && live.options.mode.value === 'acceptEdits', JSON.stringify(live.options.mode && live.options.mode.value));
    acp.disposeAll();
  }

  // 2d. What the first real runs on a Mac showed, for each plan's agent.
  {
    const run = async (envName, allow) => {
      const dir = tmp('real');
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'first line\n');
      const events = [];
      const ws = new Workspace(dir);
      const agent = new Agent(ws, { emit: (e) => events.push(e), approve: async (what) => { events.push({ type: 'asked', what }); return allow; }, reviewBrief: async () => ({ ok: true, text: '' }) });
      acp.disposeAll();
      process.env[envName] = '1';
      await agent.sendExternal({ text: 'x', checkpointId: 1 }, acp.getAgent('kimi', dir, 't'));
      delete process.env[envName];
      acp.disposeAll();
      return events;
    };
    // Claude
    let ev = await run('MOCK_CLAUDE', true);
    let line = ev.filter((e) => e.type === 'asked' || e.type === 'cmd').map((e) => (e.type === 'asked' ? 'asked' : e.phase));
    const c1 = ev.filter((e) => e.type === 'cmd' && e.id === 'c1');
    check('Claude: the command is typed only after it is approved', line.indexOf('asked') >= 0 && line.indexOf('asked') < line.indexOf('start'), line.join(','));
    check('Claude: the output is whole, and its description is not mistaken for output', c1.filter((e) => e.phase === 'data').map((e) => e.text).join('') === 'Tests  3062 passed (3062)\n', JSON.stringify(c1.filter((e) => e.phase === 'data').map((e) => e.text)));
    check('Claude: "cd <the project> &&" is left off the command', c1[0] && c1[0].command === 'npm test 2>&1 | tail -40' && ev.some((e) => e.type === 'tool' && e.id === 'c1' && e.args.command === 'npm test 2>&1 | tail -40'), c1[0] && c1[0].command);
    const said = ev.filter((e) => e.type === 'token' && e.kind === 'content').map((e) => e.text).join('');
    check('separate messages are separate paragraphs', said.includes('First thought.\n\nSecond thought.'), JSON.stringify(said.slice(0, 80)));
    check('the agent\'s own to-do list is not shown as a step', !ev.some((e) => e.type === 'tool' && /todo/i.test(e.name)));
    ev = await run('MOCK_CLAUDE', false);
    check('Claude: a command that is refused is never typed', !ev.some((e) => e.type === 'cmd' && e.id === 'c1'), JSON.stringify(ev.filter((e) => e.type === 'cmd' && e.id === 'c1')));
    // Kimi
    ev = await run('MOCK_KIMI', true);
    const k1 = ev.filter((e) => e.type === 'cmd' && e.id === 'k1');
    const ktool = ev.find((e) => e.type === 'tool' && e.id === 'k1' && e.phase === 'start');
    check('Kimi: the chat names the command, not "Bash"', !!ktool && ktool.args.command === 'npm run build', ktool && JSON.stringify(ktool.args));
    check('Kimi: only what the command printed reaches Output, not its details', k1.filter((e) => e.phase === 'data').map((e) => e.text).join('') === 'built ok\n' && k1[0].command === 'npm run build', JSON.stringify(k1.map((e) => e.text || e.command)));
    const kread = ev.find((e) => e.type === 'tool' && e.id === 'k2' && e.phase === 'start');
    check('Kimi: "Read" names the file', !!kread && kread.name === 'read_file' && kread.args.path === 'notes.txt', kread && JSON.stringify(kread));
    const kgrep = ev.find((e) => e.type === 'tool' && e.id === 'k3' && e.phase === 'start');
    check('Kimi: a search says what was searched for', !!kgrep && kgrep.name === 'search' && kgrep.args.query === 'darkMode', kgrep && JSON.stringify(kgrep));
  }
  // 2f. What the snake-game runs showed.
  {
    const run = async (envName) => {
      const dir = tmp('snake');
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'first line\n');
      const events = [];
      const ws = new Workspace(dir);
      const agent = new Agent(ws, { emit: (e) => events.push(e), approve: async (what, kind) => { events.push({ type: 'asked', what, kind }); return true; }, reviewBrief: async () => ({ ok: true, text: '' }) });
      acp.disposeAll();
      process.env[envName] = '1';
      await agent.sendExternal({ text: 'x', checkpointId: 1 }, acp.getAgent('kimi', dir, 't'));
      delete process.env[envName];
      acp.disposeAll();
      return { events, agent, dir };
    };
    let r = await run('MOCK_KIMI_ASK');
    const q = r.events.find((e) => e.type === 'asked' && /which node/.test(e.what));
    check('Kimi: the question shows the command, not "Bash"', !!q && q.what === 'which node; which npm' && q.kind === 'command', JSON.stringify(r.events.filter((e) => e.type === 'asked')));
    const w = r.events.find((e) => e.type === 'tool' && e.id === 'a2' && e.phase === 'start');
    check('Kimi: a long file being written is named, however many pieces it arrives in', !!w && w.name === 'edit_file' && w.args.path === 'index.html', w && JSON.stringify(w).slice(0, 120));
    check('Kimi: the command is typed after the answer, with its own output', r.events.filter((e) => e.type === 'cmd' && e.id === 'a1').map((e) => e.phase + ':' + (e.command || e.text || e.status)).join('|') === 'start:which node; which npm|data:/usr/bin/node|data:\n|end:finished', r.events.filter((e) => e.type === 'cmd' && e.id === 'a1').map((e) => e.phase + ':' + (e.command || e.text || e.status)).join('|'));

    r = await run('MOCK_LEFTOVERS');
    const outcome = r.events.filter((e) => ['done', 'error', 'stopped'].includes(e.type)).map((e) => e.type + (e.message ? ':' + e.message : '')).join(',');
    check('a command\'s leftovers (a browser profile, files that are not text) do not stop the request', outcome === 'done', outcome);
    const listed = r.agent.listChanges().map((c) => c.path).sort().join(',');
    check('only the text file the command made is listed as a change', listed === 'made-by-command.txt,notes.txt', listed);
    const opened = r.events.filter((e) => e.type === 'file_written' && !e.quiet).map((e) => e.path).sort().join(',');
    check('generated and hidden folders are not opened in tabs', opened === 'made-by-command.txt,notes.txt', opened);
  }

  // 2e. Test counts read the line that counts tests.
  {
    const src = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
    const body = src.slice(src.indexOf('function testCounts(out) {'), src.indexOf('// The command runs through the user\'s login shell'));
    const testCounts = new Function(`${body}; return testCounts;`)();
    const v = testCounts(' Test Files  280 passed (280)\n      Tests  3062 passed (3062)\n   Start at  13:01:30\n');
    check('test counts: Vitest\'s tests are counted, not its files', !!v && v.passed === 3062 && v.total === 3062 && v.failed === 0, JSON.stringify(v));
    const f = testCounts(' Test Files  1 failed | 279 passed (280)\n      Tests  2 failed | 3060 passed (3062)\n');
    check('test counts: failures are read from the same line', !!f && f.failed === 2 && f.passed === 3060, JSON.stringify(f));
  }

  // 3. Stop pressed while the agent is still starting: the request never runs.
  {
    const dir = tmp('stop');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'first line\n');
    const { agent, events } = newAgent(dir);
    acp.disposeAll();
    process.env.MOCK_SLOW_START = '1500';
    const run = agent.sendExternal({ text: 'x', checkpointId: 1 }, acp.getAgent('kimi', dir, 't'));
    setTimeout(() => agent.stop(), 300);
    await run;
    const kinds = events.map((e) => e.type);
    check('Stop during start-up: ends as stopped', kinds.includes('stopped') && !kinds.includes('done'), kinds.filter((k) => k !== 'changes').join(','));
    check('Stop during start-up: the file was not touched', fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8') === 'first line\n');
    check('Stop during start-up: not left busy', agent.busy === false);
    delete process.env.MOCK_SLOW_START;
    acp.disposeAll();
  }

  // 4. A file the user saves during a request is not attributed to the agent.
  {
    const dir = tmp('user');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'first line\n');
    fs.writeFileSync(path.join(dir, 'mine.txt'), 'my text\n');
    const { agent, ws } = newAgent(dir);
    acp.disposeAll();
    process.env.MOCK_PAUSE = '900';
    const run = agent.sendExternal({ text: 'x', checkpointId: 1 }, acp.getAgent('kimi', dir, 't'));
    setTimeout(async () => { await ws.writeText('mine.txt', 'my text, edited by me\n'); acp.userSaved(ws.root, 'mine.txt'); }, 500);
    await run;
    const pending = agent.listChanges().map((c) => c.path);
    check('user saves a file mid-request: not listed as the agent\'s change', !pending.includes('mine.txt'), pending.join(','));
    delete process.env.MOCK_PAUSE;
    acp.disposeAll();
  }

  // 5. An unfinished install is not reported as installed.
  {
    const home = tmp('home');
    acp.configure({ agentsDir: home, runtime: process.execPath, npmCli: '' });
    const pkg = path.join(home, 'codex', 'node_modules', '@agentclientprotocol', 'codex-acp');
    fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { 'codex-acp': 'dist/index.js' } }));
    fs.writeFileSync(path.join(pkg, 'dist', 'index.js'), '');
    fs.writeFileSync(path.join(home, 'codex', '.installing'), '1');
    check('interrupted install: counted as missing', acp.missingAgents().includes('codex'));
    fs.rmSync(path.join(home, 'codex', '.installing'));
    check('finished install: counted as installed', !acp.missingAgents().includes('codex'));
  }

  // 6. Undo asks first when the file changed after the assistant's edit.
  {
    const dir = tmp('undo');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    const { agent } = newAgent(dir);
    agent.startCheckpoint(1);
    await agent.writeChange('a.txt', 'one\ntwo\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nmy own later edit\n');
    const r1 = await agent.undoChange('a.txt');
    check('Undo after a hand edit: reports a conflict instead of overwriting', r1.length === 1 && r1[0].conflict === true && fs.readFileSync(path.join(dir, 'a.txt'), 'utf8').includes('my own later edit'));
    const r2 = await agent.undoChange('a.txt', true);
    check('Undo confirmed: restores the original', r2.length === 1 && !r2[0].conflict && fs.readFileSync(path.join(dir, 'a.txt'), 'utf8') === 'one\n');
  }

  // 7. A stopped turn keeps the user's request in the history.
  {
    const { agent } = newAgent(tmp('hist'));
    agent.messages.push({ role: 'user', content: 'do the thing' }, { role: 'assistant', content: '', tool_calls: [{ id: '1', type: 'function', function: { name: 'read_file', arguments: '{}' } }, { id: '2', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }, { role: 'tool', tool_call_id: '1', content: 'x' });
    agent.dropUnfinishedTurn();
    const roles = agent.messages.map((m) => m.role).join(',');
    check('stopped turn: dangling tool exchange removed, user request kept', roles === 'system,user', roles);
    agent.messages.push({ role: 'assistant', content: '', tool_calls: [{ id: '3', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }, { role: 'tool', tool_call_id: '3', content: 'y' });
    agent.dropUnfinishedTurn();
    check('step-limited turn: completed tool work kept', agent.messages.length === 4);
  }

  // 8. Files that are not UTF-8 text are refused rather than damaged.
  {
    const dir = tmp('enc');
    const ws = new Workspace(dir);
    fs.writeFileSync(path.join(dir, 'img.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]));
    fs.writeFileSync(path.join(dir, 'latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])); // "café" in Windows-1252
    fs.writeFileSync(path.join(dir, 'ok.txt'), 'café ✓\n');
    const tryRead = async (f) => { try { await ws.readText(f); return 'opened'; } catch (e) { return e.message; } };
    check('binary file: refused', /not a text file/.test(await tryRead('img.png')));
    check('Windows-1252 file: refused with a clear reason', /not saved as UTF-8/.test(await tryRead('latin1.txt')));
    check('UTF-8 file: opens', (await tryRead('ok.txt')) === 'opened');
  }

  // 9. A drive root works as a project, and paths outside are still refused.
  {
    const drive = path.parse(os.tmpdir()).root; // for example C:\
    const ws = new Workspace(drive);
    let inside = '';
    try { inside = ws.abs('some folder/file.txt'); } catch (e) { inside = `threw ${e.message}`; }
    check('drive root as project: a path inside resolves', inside.toLowerCase() === path.join(drive, 'some folder', 'file.txt').toLowerCase(), inside);
    const ws2 = new Workspace(tmp('proj'));
    let escaped = false;
    try { ws2.abs('../elsewhere.txt'); escaped = true; } catch { /* refused */ }
    check('path traversal: still refused', !escaped);
  }

  // 10. rename keeps the pending change pointing at the file.
  {
    const dir = tmp('ren');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    const { agent, ws } = newAgent(dir);
    agent.startCheckpoint(1);
    await agent.writeChange('a.txt', 'one\ntwo\n');
    const to = await ws.rename('a.txt', 'b.txt');
    agent.pathMoved('a.txt', to);
    await agent.undoChange(null, true);
    check('rename then Undo: the renamed file is restored, no stray copy', fs.readFileSync(path.join(dir, 'b.txt'), 'utf8') === 'one\n' && !fs.existsSync(path.join(dir, 'a.txt')));
  }

  // 18. Fixes from the second audit.
  {
    const { moveOldData } = require(path.join(root, 'migrate.js'));
    // Another program's folder that happens to be called Spark is left alone.
    const base = tmp('foreign');
    fs.mkdirSync(path.join(base, 'Spark', 'user'), { recursive: true });
    fs.writeFileSync(path.join(base, 'Spark', 'user', 'profile.xml'), '<x/>');
    moveOldData(path.join(base, 'TGTHR'));
    check('rename: a folder called Spark that is not ours is not touched', fs.existsSync(path.join(base, 'Spark', 'user', 'profile.xml')) && !fs.existsSync(path.join(base, 'TGTHR')));
    // The agents already fetched into the new folder: the old copy is cleared, the rest moves, the old folder goes.
    const b2 = tmp('agentsdup');
    fs.mkdirSync(path.join(b2, 'Spark', 'agents', 'claude'), { recursive: true });
    fs.mkdirSync(path.join(b2, 'Spark', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(b2, 'Spark', 'state.json'), '{}');
    fs.mkdirSync(path.join(b2, 'TGTHR', 'agents'), { recursive: true });
    moveOldData(path.join(b2, 'TGTHR'));
    check('rename: nothing is left behind in the old folder', !fs.existsSync(path.join(b2, 'Spark')) && fs.existsSync(path.join(b2, 'TGTHR', 'sessions')) && fs.existsSync(path.join(b2, 'TGTHR', 'state.json')));

    // A stray project file in Downloads does not turn Downloads into a project or hide what is inside it.
    const { scan } = require(path.join(root, 'projects.js'));
    const home = tmp('home2');
    const mk = (rel, files) => { const d = path.join(home, rel); fs.mkdirSync(d, { recursive: true }); for (const f of files) fs.writeFileSync(path.join(d, f), '{}'); };
    mk('Downloads', ['requirements.txt']);
    mk('Downloads/realproj', ['package.json']);
    mk('code/api/public', ['package.json']);   // a folder called "public" deeper down is not a system folder
    mk('Public/shared', ['package.json']);     // the one in the home folder is
    const names = (await scan({ home, deep: true })).map((p) => p.name).sort().join(',');
    check('project scan: stray files and common folder names do not hide or invent projects', names === 'public,realproj', names);
  }

  // 17. A copy installed under the earlier name keeps its settings.
  {
    const { moveOldData } = require(path.join(root, 'migrate.js'));
    const base = tmp('rename');
    const old = path.join(base, 'Spark');
    fs.mkdirSync(path.join(old, 'accounts', 'claude'), { recursive: true });
    fs.writeFileSync(path.join(old, 'state.json'), '{"settings":{"setupDone":true}}');
    fs.writeFileSync(path.join(old, 'accounts', 'claude', 'x'), '1');
    const now = path.join(base, 'TGTHR');
    moveOldData(now);
    check('rename: settings and sign-ins move to the new folder', fs.existsSync(path.join(now, 'state.json')) && fs.existsSync(path.join(now, 'accounts', 'claude', 'x')) && !fs.existsSync(path.join(old, 'state.json')));
    // The installer may already have created the new folder (it puts the agents there first).
    const base2 = tmp('rename2');
    fs.mkdirSync(path.join(base2, 'Spark', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(base2, 'Spark', 'state.json'), '{"a":1}');
    fs.mkdirSync(path.join(base2, 'TGTHR', 'agents'), { recursive: true });
    moveOldData(path.join(base2, 'TGTHR'));
    check('rename: works when the new folder already exists', fs.existsSync(path.join(base2, 'TGTHR', 'state.json')) && fs.existsSync(path.join(base2, 'TGTHR', 'sessions')) && fs.existsSync(path.join(base2, 'TGTHR', 'agents')));
    // Settings already in the new folder are never overwritten.
    fs.mkdirSync(path.join(base2, 'Spark'), { recursive: true });
    fs.writeFileSync(path.join(base2, 'Spark', 'state.json'), '{"old":true}');
    moveOldData(path.join(base2, 'TGTHR'));
    check('rename: newer settings are not overwritten', fs.readFileSync(path.join(base2, 'TGTHR', 'state.json'), 'utf8') === '{"a":1}');
  }

  // 16. A file with spaces in its name can be attached with @"...".
  {
    const dir = tmp('mention');
    fs.writeFileSync(path.join(dir, 'my notes.txt'), 'spaced file\n');
    fs.writeFileSync(path.join(dir, 'plain.txt'), 'plain file\n');
    const { agent } = newAgent(dir);
    const block = await agent.mentionBlock('look at @"my notes.txt" and @plain.txt, please');
    check('attach: a name with spaces and a plain name are both attached', block.includes('spaced file') && block.includes('plain file'), block.slice(0, 80));
  }

  // 15. Source control and the edit summary.
  {
    const { lineDelta } = require(path.join(root, 'agent.js'));
    check('line counts: an added and a rewritten line', JSON.stringify(lineDelta('a\nb\nc\n', 'a\nB\nc\nd\n')) === '[2,1]', JSON.stringify(lineDelta('a\nb\nc\n', 'a\nB\nc\nd\n')));
    const dir = tmp('stats');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n');
    const { agent } = newAgent(dir);
    agent.startCheckpoint(1);
    await agent.writeChange('a.txt', 'one\ntwo\nthree\n');
    await agent.writeChange('new.txt', 'hello\n');
    const st = await agent.changeStats();
    const a = st.find((s) => s.path === 'a.txt');
    const n = st.find((s) => s.path === 'new.txt');
    check('edit summary: counts lines added per file', !!a && a.added === 1 && a.removed === 0 && !!n && n.isNew && n.added === 1, JSON.stringify(st));

    const git = require(path.join(root, 'git.js'));
    const h = git.parseHead('## main...origin/main [ahead 2, behind 1]');
    check('git: reads branch, ahead and behind', h.branch === 'main' && h.ahead === 2 && h.behind === 1 && git.parseHead('## No commits yet on dev').branch === 'dev');
    const none = await git.info(tmp('norepo'));
    check('git: a folder that is not a repository is reported as such', none.repo === false && none.files.length === 0);
    const { execFileSync } = require('child_process');
    let hasGit = true;
    try { execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true }); } catch { hasGit = false; }
    if (hasGit) {
      const repo = tmp('repo');
      const g = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore', windowsHide: true });
      g('init', '-q', '-b', 'main'); g('config', 'user.name', 'Test'); g('config', 'user.email', 'test@example.com'); g('config', 'core.autocrlf', 'false');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
      g('add', '-A'); g('commit', '-qm', 'first');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
      fs.mkdirSync(path.join(repo, 'sub'));
      fs.writeFileSync(path.join(repo, 'sub', 'b.txt'), 'new\n');
      const i = await git.info(repo);
      const states = i.files.map((f) => `${f.path}=${f.state}`).sort().join(',');
      check('git: lists what changed since the last commit', i.repo && i.branch === 'main' && states === 'a.txt=M,sub/b.txt=A', states);
      check('git: gives the file as it was at the last commit', (await git.original(repo, 'a.txt')) === 'one\n' && (await git.original(repo, 'sub/b.txt')) === null);
      check('git: an empty message is refused', (await git.commit(repo, '  ')).ok === false);
      // A project that is one folder inside a bigger repository sees its own files, by its own paths.
      fs.mkdirSync(path.join(repo, 'apps', 'site'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'apps', 'site', 'page.txt'), 'x\n');
      const inner = await git.info(path.join(repo, 'apps', 'site'));
      check('git: a project inside a bigger repository lists only its own files', inner.files.length === 1 && inner.files[0].path === 'page.txt', JSON.stringify(inner.files));
      // Names outside plain English letters, names with spaces, and a renamed file.
      fs.writeFileSync(path.join(repo, 'caf\u00e9 \u65e5\u672c.txt'), 'x\n');
      fs.writeFileSync(path.join(repo, 'my notes.txt'), 'x\n');
      const odd = (await git.info(repo)).files.map((f) => f.path);
      check('git: names with accents, other scripts and spaces come through as they are', odd.includes('caf\u00e9 \u65e5\u672c.txt') && odd.includes('my notes.txt'), JSON.stringify(odd));
      const c = await git.commit(repo, 'second');
      check('git: commit records everything', c.ok && (await git.info(repo)).files.length === 0, c.message);

      // Commit only the files chosen; revert one file; push to and pull from a server (a folder standing in for one).
      fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\nthree\n');
      fs.writeFileSync(path.join(repo, 'keep out.txt'), 'not yet\n');
      const part = await git.commit(repo, 'only a', ['a.txt']);
      const after = (await git.info(repo)).files.map((f) => f.path).join(',');
      check('git: only the ticked files are committed', part.ok && after === 'keep out.txt', `${part.message} | left: ${after}`);
      fs.writeFileSync(path.join(repo, 'a.txt'), 'scribble\n');
      const back = await git.discard(repo, 'a.txt');
      check('git: reverting a file brings back the last commit', back.ok && fs.readFileSync(path.join(repo, 'a.txt'), 'utf8') === 'one\ntwo\nthree\n', back.message);
      const server = tmp('server');
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', server], { stdio: 'ignore', windowsHide: true });
      const none = await git.pull(repo);
      check('git: pulling with no server set gives a plain reason', none.ok === false && !/fatal/.test(none.message), none.message);
      g('remote', 'add', 'origin', server);
      const up = await git.push(repo);
      const head = await git.info(repo);
      check('git: push publishes the branch and links it', up.ok && head.upstream === true && head.ahead === 0, `${up.message} | upstream=${head.upstream}`);
      // Someone else pushes a commit; pull brings it in.
      const other = tmp('other');
      execFileSync('git', ['clone', '-q', server, other], { stdio: 'ignore', windowsHide: true });
      const o = (...args) => execFileSync('git', args, { cwd: other, stdio: 'ignore', windowsHide: true });
      o('config', 'user.name', 'Other'); o('config', 'user.email', 'other@example.com');
      fs.writeFileSync(path.join(other, 'from-other.txt'), 'hi\n');
      o('add', '-A'); o('commit', '-qm', 'theirs'); o('push', '-q');
      execFileSync('git', ['fetch', '-q'], { cwd: repo, stdio: 'ignore', windowsHide: true });
      const behind = (await git.info(repo)).behind;
      const down = await git.pull(repo);
      check('git: pull brings in the server\'s commits', behind === 1 && down.ok && fs.existsSync(path.join(repo, 'from-other.txt')), `behind=${behind} ${down.message}`);
    }
  }

  // 14. Every file the app loads is included in the installer.
  {
    const listed = require(path.join(root, 'package.json')).build.files;
    const missing = new Set();
    const seen = new Set();
    const follow = (file) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = fs.readFileSync(path.join(root, file), 'utf8');
      for (const m of src.matchAll(/require\('\.\.?\/([\w./-]+\.js)'\)/g)) {
        const rel = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[0].includes("'../") ? '..' : '.', m[1]));
        if (!fs.existsSync(path.join(root, rel))) continue;
        if (!listed.includes(rel) && !listed.some((g) => g.endsWith('/**/*') && rel.startsWith(g.slice(0, -4)))) missing.add(rel);
        follow(rel);
      }
    };
    follow('main.js');
    follow('scripts/install-agents.js');
    check('installer: includes every file the app loads', missing.size === 0, [...missing].join(','));
  }

  // 13. Projects already on the computer are found, and only real ones.
  {
    const { scan } = require(path.join(root, 'projects.js'));
    const home = tmp('home');
    const mk = (rel, files) => { const d = path.join(home, rel); fs.mkdirSync(d, { recursive: true }); for (const f of files) { if (f.endsWith('/')) fs.mkdirSync(path.join(d, f), { recursive: true }); else fs.writeFileSync(path.join(d, f), 'ref: refs/heads/dev\n'); } return d; };
    mk('code/site', ['.git/', 'package.json']);
    fs.writeFileSync(path.join(home, 'code', 'site', '.git', 'HEAD'), 'ref: refs/heads/dev\n');
    mk('code/site/packages/inner', ['package.json']);      // inside a project: not listed separately
    mk('work/a/b/tool', ['go.mod']);
    mk('AppData/Roaming/thing', ['package.json']);          // a program's own files
    mk('code/site2/node_modules/dep', ['package.json']);
    mk('photos/2024', ['a.jpg']);                            // not a project
    const own = mk('TGTHR Projects', ['package.json']);     // TGTHR's own folder is never listed
    const mine = mk('TGTHR Projects/made-here', []);
    fs.writeFileSync(path.join(home, 'package.json'), '{}'); // the home folder itself is never a project
    const list = await scan({ home, never: [own], extra: [mine, path.join(home, 'gone')] });
    const names = list.map((p) => p.name).sort().join(',');
    check('project scan: finds real projects only', names === 'made-here,site,tool', names);
    const site = list.find((p) => p.name === 'site');
    check('project scan: reads the branch', !!site && site.branch === 'dev');
    const t0 = Date.now();
    await scan({ home });
    check('project scan: quick on a small home folder', Date.now() - t0 < 3000);
  }

  // 12. Model and thinking level inside a plan.
  {
    const dir = tmp('opts');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'first line\n');
    acp.disposeAll();
    acp.setPrefs({});
    const st = await acp.accountStatus('kimi', dir, 't');
    const o = st.options || {};
    check('plan options: the model and thinking lists are read', !!o.model && o.model.value === 'small' && o.model.choices.length === 3 && !!o.level && o.level.choices.length === 3, JSON.stringify(o).slice(0, 120));
    const a1 = await acp.chooseOption('kimi', 'model', 'big', dir, 't');
    check('choose a model: it is set and its thinking levels are offered', a1.model.value === 'big' && a1.level.choices.some((c) => c.value === 'xhigh'));
    const a2 = await acp.chooseOption('kimi', 'level', 'xhigh', dir, 't');
    check('choose a thinking level: it is set', a2.level.value === 'xhigh' && a2.model.value === 'big');
    // A chat started afterwards uses the choice.
    const { agent } = newAgent(dir);
    const live = acp.getAgent('kimi', dir, 't');
    await agent.sendExternal({ text: 'x', checkpointId: 1 }, live);
    check('a new chat starts with the chosen model and level', live.options.model.value === 'big' && live.options.level.value === 'xhigh');
    // Changing while that agent is running and idle applies to it directly.
    const a3 = await acp.chooseOption('kimi', 'model', 'small', dir, 't');
    check('change on a running agent: applied, and a level the model lacks falls back', live.options.model.value === 'small' && a3.level.value === 'low', JSON.stringify(a3.level && a3.level.value));
    check('choices are remembered', acp.getPrefs().kimi.model === 'small');
    acp.disposeAll();
    acp.setPrefs({});
  }

  // 11. TGTHR keeps its own sign-ins: nothing already on the computer counts, and a new installation clears them.
  {
    const base = tmp('acct');
    acp.configure({ agentsDir: path.join(base, 'agents'), runtime: process.execPath, npmCli: '' });
    process.env.ANTHROPIC_API_KEY = 'x'; process.env.OPENAI_API_KEY = 'x';
    const env = acp.agentEnv();
    delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY;
    const own = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'KIMI_CODE_HOME'].every((k) => String(env[k] || '').startsWith(path.join(base, 'accounts')));
    check('sign-ins: each agent is pointed at a folder of TGTHR\'s own', own);
    check('sign-ins: keys in the environment are not passed on', !env.ANTHROPIC_API_KEY && !env.OPENAI_API_KEY);
    fs.writeFileSync(path.join(base, 'accounts', 'claude', 'marker'), '1');
    acp.forgetAccounts();
    check('new installation: earlier sign-ins are cleared', !fs.existsSync(path.join(base, 'accounts')));
  }

  console.log(results.join('\n'));
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  acp.disposeAll();
  setTimeout(() => process.exit(failed ? 1 : 0), 400);
})().catch((e) => { console.log(results.join('\n')); console.error('TEST RUN FAILED', e); process.exit(2); });
