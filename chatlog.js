// Turns a saved chat into a readable Markdown log: everything shown in the chat panel, every
// brief sent to the coder, every tool call and failure, and what the orchestrator had in memory.
// Used by "Export chat log" so a chat that went wrong can be reviewed afterwards.

const fence = '```';
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s; };
const time = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`; };

function chatToMarkdown({ root, chat, agentState }) {
  const out = [];
  out.push(`# Spark chat log: ${chat.title || 'Untitled chat'}`, '');
  out.push(`- Project: ${root}`);
  out.push(`- Started: ${new Date(chat.createdAt).toLocaleString()}`);
  out.push(`- Exported: ${new Date().toLocaleString()}`);
  out.push('', '> This log contains everything typed into the chat, including any passwords or keys. Check it before sharing.', '');
  out.push('## Conversation', '');

  let turn = 0;
  for (const t of chat.transcript) {
    if (t.type === 'user') {
      turn++;
      out.push('', `### ${turn}. You`, '', t.text, '');
    } else if (t.type === 'token') {
      out.push(`**${t.agent === 'coder' ? 'Coder' : 'Orchestrator'}:** ${t.text.trim()}`, '');
    } else if (t.type === 'tool') {
      if (t.phase !== 'end') continue;
      const target = t.args.path ?? t.args.query ?? t.args.command ?? '';
      out.push(`- ${t.agent} → \`${t.name}\` ${target}${t.ok ? '' : `  **FAILED**${t.note ? `: ${t.note}` : ''}`}`);
    } else if (t.type === 'coder_start') {
      out.push('', `**Brief sent to the coder** (files: ${t.files.join(', ') || 'none'}):`, '', fence, t.task, fence, '');
    } else if (t.type === 'coder_end') {
      out.push('', `**Coder finished.** Files actually changed: ${t.changed.length ? t.changed.join(', ') : 'NONE'}`, '');
    } else if (t.type === 'done') {
      out.push('', `_Finished${typeof t.ms === 'number' ? ` in ${time(t.ms)}` : ''}_`, '');
    } else if (t.type === 'error') {
      out.push('', `**Error:** ${t.message}`, '');
    } else if (t.type === 'stopped') {
      out.push('', '_Stopped by you_', '');
    } else if (t.type === 'notice') {
      out.push(`_${t.text}_`, '');
    }
  }

  const messages = (agentState && agentState.messages) || [];
  if (messages.length) {
    out.push('', '## What the orchestrator had in memory', '');
    out.push('This is the exact conversation the orchestrator model was given, including what each tool returned.', '');
    for (const m of messages) {
      if (m.role === 'user') out.push('**USER**', '', fence, clip(m.content, 4000), fence, '');
      else if (m.role === 'tool') out.push('**TOOL RESULT**', '', fence, clip(m.content, 2500), fence, '');
      else {
        if (m.content) out.push('**ORCHESTRATOR**', '', clip(m.content, 4000), '');
        for (const tc of m.tool_calls || []) out.push(`**ORCHESTRATOR CALLED** \`${tc.function.name}\``, '', fence, clip(tc.function.arguments, 3000), fence, '');
      }
    }
  }
  return out.join('\n');
}

module.exports = { chatToMarkdown };
