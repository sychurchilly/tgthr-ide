// Smaller models often write a tool call out as text (a JSON block, or <tool_call> tags) instead of
// making a real tool call. This finds those and turns them into real ones, so the work still happens.

function tryParse(text) {
  const t = String(text || '').trim();
  if (!t.startsWith('{')) return null;
  try { return JSON.parse(t); } catch { /* fall through */ }
  // Some models leave a trailing comma or wrap several objects; try the first balanced object.
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { try { return JSON.parse(t.slice(0, i + 1)); } catch { return null; } } }
  }
  return null;
}

// Returns a list of tool calls in the API's shape, or an empty list.
function textToolCalls(content, tools) {
  const text = String(content || '');
  if (!text.includes('{')) return [];
  const names = new Set(tools.map((t) => t.function.name));
  const candidates = [];
  for (const m of text.matchAll(/<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/g)) candidates.push(m[1]);
  for (const m of text.matchAll(/```[a-zA-Z]*\s*\n([\s\S]*?)```/g)) candidates.push(m[1]);
  if (!candidates.length) candidates.push(text.slice(text.indexOf('{')));
  const calls = [];
  for (const c of candidates) {
    const j = tryParse(c);
    if (!j || typeof j !== 'object') continue;
    const name = j.name || (j.function && j.function.name) || j.tool || j.tool_name;
    let args = j.arguments ?? j.parameters ?? (j.function && j.function.arguments) ?? j.args ?? j.input;
    if (!names.has(name) || args === undefined || args === null) continue;
    if (typeof args !== 'string') args = JSON.stringify(args);
    calls.push({ id: `text${Date.now()}${calls.length}`, type: 'function', function: { name, arguments: args } });
  }
  return calls;
}

module.exports = { textToolCalls };
