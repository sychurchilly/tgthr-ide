// Scores the prompt improver on a fixed set of requests.
//   node eval/run.js            (thinking off)
//   node eval/run.js --think    (thinking on)
// Needs the orchestrator model running on port 8080 (start Spark, or let this script start it).
// Each case is checked twice: on what the model wrote by itself, and after Spark's exact-value check.
const os = require('os');
const path = require('path');
const fs = require('fs');
const { SYSTEM, SCHEMA, buildInput, parseBrief, enforceValues, renderBrief } = require('../improver');
const { ModelServers, MODELS } = require('../servers');

const think = process.argv.includes('--think');
const URL = process.env.SPARK_ORCHESTRATOR_URL || 'http://127.0.0.1:8080';
const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'cases.json'), 'utf8'));

async function callModel(input) {
  const res = await fetch(`${URL}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: input }],
      temperature: 0.3,
      max_tokens: 1400,
      response_format: { type: 'json_schema', json_schema: { name: 'brief', schema: SCHEMA, strict: true } },
      chat_template_kwargs: { enable_thinking: think },
    }),
  });
  if (!res.ok) throw new Error(`model returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  return j.choices[0].message.content;
}

function check(c, brief, text) {
  const problems = [];
  if (!brief) return ['no valid JSON'];
  const asksQuestion = !!brief.question && !brief.steps.length;
  if (c.question && !asksQuestion) problems.push('should have asked a question');
  if (!c.question && asksQuestion) problems.push(`asked a question instead: "${brief.question.slice(0, 60)}"`);
  if (c.question) return problems;
  for (const v of c.contains || []) if (!text.includes(v)) problems.push(`missing value: ${v.slice(0, 50)}`);
  for (const v of c.notContains || []) if (text.includes(v)) problems.push(`should not contain: ${v}`);
  if (c.filesAny && !c.filesAny.some((f) => brief.files.includes(f))) problems.push(`files ${JSON.stringify(brief.files)} include none of ${JSON.stringify(c.filesAny)}`);
  if (c.filesMatch && !brief.files.some((f) => new RegExp(c.filesMatch, 'i').test(f))) problems.push(`no file matching ${c.filesMatch} in ${JSON.stringify(brief.files)}`);
  if (c.stepsMatch && !new RegExp(c.stepsMatch, 'i').test(brief.steps.join(' '))) problems.push(`steps do not mention ${c.stepsMatch}`);
  if (!brief.goal) problems.push('empty goal');
  return problems;
}

(async () => {
  // Start the orchestrator model if nothing is serving it.
  let servers = null;
  const up = await fetch(`${URL}/health`).then((r) => r.ok).catch(() => false);
  if (!up) {
    const only = MODELS.filter((m) => m.key === 'orchestrator');
    MODELS.length = 0; MODELS.push(...only);
    const tmp = path.join(os.tmpdir(), 'spark-eval');
    servers = new ModelServers({ llamaDir: path.join(os.homedir(), 'llama.cpp'), modelsDir: path.join(tmp, 'm'), extraModelDirs: [path.join(os.homedir(), 'models')], logDir: path.join(tmp, 'logs'), emit: () => {} });
    await servers.ensureAll();
  }
  let rawPass = 0;
  let finalPass = 0;
  const t0 = Date.now();
  for (const c of cases) {
    const input = buildInput({ text: c.text, turns: c.turns, map: c.map });
    const started = Date.now();
    let brief = null;
    try { brief = parseBrief(await callModel(input)); } catch (e) { console.log(`  ! ${e.message}`); }
    const rawProblems = check(c, brief, brief ? JSON.stringify(brief) : '');
    let finalProblems = rawProblems;
    if (brief && !(brief.question && !brief.steps.length)) {
      const fixed = JSON.parse(JSON.stringify(brief));
      // In the app, values from the current message are enforced by code; earlier turns rely on the model.
      enforceValues(fixed, c.text);
      finalProblems = check(c, fixed, renderBrief(fixed, c.text));
    }
    if (!rawProblems.length) rawPass++;
    if (!finalProblems.length) finalPass++;
    console.log(`${finalProblems.length ? 'FAIL' : 'pass'}  ${c.name}  (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    for (const p of finalProblems) console.log(`        - ${p}`);
    if (!finalProblems.length && rawProblems.length) console.log(`        (model alone failed: ${rawProblems.join('; ').slice(0, 140)})`);
    if (process.argv.includes('--show') && brief) console.log(JSON.stringify(brief, null, 1).split('\n').map((l) => '        ' + l).join('\n'));
  }
  console.log(`\nthinking ${think ? 'on' : 'off'}: model alone ${rawPass}/${cases.length}, with Spark's value check ${finalPass}/${cases.length}, ${Math.round((Date.now() - t0) / 1000)}s total`);
  servers?.stopAll();
})().catch((e) => { console.error(e); process.exit(1); });
