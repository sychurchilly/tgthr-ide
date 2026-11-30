// The orchestrator's job: turn the user's message into a better prompt for the coder.
// One model call, no tools. The output is forced into a fixed structure, and code (not the model)
// guarantees that every exact value the user typed survives into the brief.

const SYSTEM = `You improve prompts for a coding model. You are given a user's message plus context about their project, and you write a clear brief that a separate coding model will carry out. The coding model can read, search and edit the project's files and run commands. It cannot see the user's message or this context: it sees only your brief.

Write the brief so it can be followed without guessing:
- goal: one or two sentences saying what the user wants, in plain words.
- exact_values: every literal value the user gave that must be used as written: URLs, IDs, keys, names, numbers, file names, wording for text on screen. Copy them character for character. Label each one, for example "token URL: https://...". If the user gave none, use an empty list.
- files: files from the project map that are probably involved. Use real paths from the map. If you cannot tell, give your best one or two guesses; the coder will search. For a brand-new project, name the files to create.
- steps: short, concrete steps in order. Say what to change and where. If the same thing appears in several places, say to change every one. If the user asked to run or test something, make running it a step.
- done_when: how to tell the work is finished, in one sentence.
- question: leave this empty unless the request cannot be carried out without one specific missing fact. Then ask one short question and leave the other fields minimal. Do not ask for confirmation, and do not ask about things you can reasonably assume.

Rules:
- Never replace a value with a description of it. Wrong: "use the correct API endpoint". Right: "set the token URL to https://example.com/oauth2/token".
- Use the recent conversation to resolve words like "it", "that", "again" and "the script" into the specific file or thing.
- Do not invent requirements the user did not ask for. Do not add tests, refactors or extra features.
- Do not write the code yourself. Describe the change.
- The examples below only show the shape of a good brief. Take the language, tools, commands and file names from this project and this conversation, never from the examples.
- Reply with the JSON object only.

Example 1
User message: "This is the post request to get the API key: https://auth.acme.test/v2/companies/!55/oauth2/token client_id - ab12-cd34 client_secret - Zx9Qw7 grant_type - client_credentials"
Project map: api_client.py (40 lines): APIClient / examples.py (60 lines): example_get, example_post
Good brief:
{"question":"","goal":"Make the script request its access token from the user's real token URL with the user's real credentials, replacing the placeholder values.","exact_values":["token URL: https://auth.acme.test/v2/companies/!55/oauth2/token","client_id: ab12-cd34","client_secret: Zx9Qw7","grant_type: client_credentials","Content-Type: application/x-www-form-urlencoded"],"files":["api_client.py","examples.py"],"steps":["In api_client.py, make the token request POST to the exact token URL above, sending client_id, client_secret and grant_type as form fields.","In examples.py, replace every placeholder client id, client secret and base URL with the values above. There may be several copies; change all of them.","Read both files afterwards to confirm no placeholder such as api.example.com is left."],"done_when":"No placeholder credentials or example.com URLs remain and the token request uses the exact URL above."}

Example 2
Recent conversation: USER: add a multiply function to the math helpers / ASSISTANT: Added multiply(a, b) to src/math.js and exported it.
User message: "run it"
Good brief:
{"question":"","goal":"Run the project so the user can see whether the new multiply function works.","exact_values":[],"files":["src/math.js","src/index.js"],"steps":["Run the project's entry file with node, for example: node src/index.js","Report what the output shows, quoting any error text exactly."],"done_when":"The command has been run and its output reported to the user."}

Example 3
User message: "make it look nicer"
Project map: index.html (30 lines) / styles.css (12 lines)
Good brief:
{"question":"","goal":"Improve the visual design of the page without changing its content.","exact_values":[],"files":["styles.css","index.html"],"steps":["In styles.css, improve spacing, typography and colour so the page looks clean and modern.","Keep all existing text and structure in index.html; only add class names if needed."],"done_when":"The page keeps the same content with a visibly cleaner layout."}`;

const SCHEMA = {
  type: 'object',
  properties: {
    question: { type: 'string' },
    goal: { type: 'string' },
    exact_values: { type: 'array', items: { type: 'string' } },
    files: { type: 'array', items: { type: 'string' } },
    steps: { type: 'array', items: { type: 'string' } },
    done_when: { type: 'string' },
  },
  required: ['question', 'goal', 'exact_values', 'files', 'steps', 'done_when'],
  additionalProperties: false,
};

const clip = (s, n) => { s = String(s || ''); return s.length > n ? `${s.slice(0, n)}\n[cut]` : s; };

// Everything the improver is shown for one request.
function buildInput({ text, turns = [], map = '', rules = '', activeFile = '', selection = '', attachments = '' }) {
  const parts = [];
  if (map) parts.push(`# Project map (files and what they define)\n${clip(map, 5000)}`);
  if (rules) parts.push(`# Project rules from the user\n${clip(rules, 2500)}`);
  if (turns.length) {
    parts.push(`# Recent conversation (oldest first)\n${turns.slice(-6).map((t) => `USER: ${clip(t.user, 700)}\nASSISTANT: ${clip(t.reply || '(no reply)', 500)}`).join('\n\n')}`);
  }
  if (activeFile) parts.push(`# File open in the editor\n${activeFile}`);
  if (selection) parts.push(`# Text the user has selected in that file\n${clip(selection, 2000)}`);
  if (attachments) parts.push(`# Files the user attached${clip(attachments, 6000)}`);
  parts.push(`# The user's new message\n${text}`);
  return parts.join('\n\n');
}

function parseBrief(content) {
  let raw = String(content || '').trim();
  const a = raw.indexOf('{');
  const b = raw.lastIndexOf('}');
  if (a >= 0 && b > a) raw = raw.slice(a, b + 1);
  let j;
  try { j = JSON.parse(raw); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const list = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []);
  return {
    question: String(j.question || '').trim(),
    goal: String(j.goal || '').trim(),
    exact_values: list(j.exact_values),
    files: list(j.files),
    steps: list(j.steps),
    done_when: String(j.done_when || '').trim(),
  };
}

// Literal values in the user's message that must not be paraphrased away:
// URLs, e-mail addresses, quoted text, and anything that looks like an ID, key, number or file name.
function hardTokens(text) {
  const out = new Set();
  const src = String(text || '');
  for (const m of src.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)) out.add(m[0].replace(/[.,;:!?]+$/, ''));
  for (const m of src.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g)) out.add(m[0]);
  for (const m of src.matchAll(/"([^"\n]{2,80})"|`([^`\n]{2,80})`/g)) out.add(m[1] || m[2]);
  for (const word of src.split(/\s+/)) {
    const t = word.replace(/^[("'`[{<]+/, '').replace(/[)"'`\]}>.,;:!?]+$/, '');
    if (t.length < 4 || /^https?:\/\//.test(t)) continue;
    const hasDigit = /\d/.test(t);
    const looksLikeId = hasDigit && (t.length >= 5 || /[^\w]/.test(t));
    const looksLikeName = /^[\w./\\-]+\.[A-Za-z]{1,5}$/.test(t) || /[a-z][A-Z]/.test(t) || (/_/.test(t) && /^[\w.-]+$/.test(t));
    if (looksLikeId || looksLikeName) out.add(t);
  }
  return [...out];
}

// Add any value the model dropped. Returns the names of the values that had to be added.
function enforceValues(brief, userText) {
  const hay = JSON.stringify(brief);
  const missing = hardTokens(userText).filter((t) => !hay.includes(t) && !hay.includes(JSON.stringify(t).slice(1, -1)));
  for (const t of missing) brief.exact_values.push(t);
  return missing;
}

function renderBrief(brief, userText) {
  const lines = [];
  lines.push('## Goal', brief.goal || '(see the original request below)', '');
  if (brief.exact_values.length) lines.push('## Exact values (use these exactly as written)', ...brief.exact_values.map((v) => `- ${v}`), '');
  if (brief.files.length) lines.push('## Files likely involved', ...brief.files.map((f) => `- ${f}`), '');
  if (brief.steps.length) lines.push('## Steps', ...brief.steps.map((s, i) => `${i + 1}. ${s}`), '');
  if (brief.done_when) lines.push('## Done when', brief.done_when, '');
  lines.push('## Original request, word for word', String(userText).trim());
  return lines.join('\n');
}

module.exports = { SYSTEM, SCHEMA, buildInput, parseBrief, hardTokens, enforceValues, renderBrief };
