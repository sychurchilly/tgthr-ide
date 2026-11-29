// Cloud model providers. Each one either speaks the OpenAI chat-completions format (OpenAI, Gemini,
// OpenRouter, any custom address) or is Anthropic, which is called through its own SDK.
// Conversations are kept in one neutral shape (role/content/tool_calls) and converted per provider.
const Anthropic = require('@anthropic-ai/sdk').default || require('@anthropic-ai/sdk');

const PROVIDERS = {
  anthropic: {
    name: 'Anthropic (Claude)',
    kind: 'anthropic',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    defaultModel: 'claude-opus-5-5',
    note: 'API key only. Anthropic does not allow Claude subscriptions to be used in other apps.',
  },
  openai: {
    name: 'OpenAI',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    keyUrl: 'https://platform.openai.com/api-keys',
    note: 'API key. A ChatGPT subscription is separate from API access.',
  },
  gemini: {
    name: 'Google Gemini',
    kind: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyUrl: 'https://aistudio.google.com/apikey',
    note: 'API key from Google AI Studio.',
  },
  openrouter: {
    name: 'OpenRouter',
    kind: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyUrl: 'https://openrouter.ai/keys',
    signIn: true,
    reportsCost: true,
    note: 'Sign in or paste a key. One account gives access to models from many companies, and it reports the real cost of each request.',
  },
  custom: {
    name: 'Custom address',
    kind: 'openai',
    baseUrl: '',
    keyOptional: true,
    note: 'Any service that speaks the OpenAI chat format, including one on your own network. The address usually ends in /v1.',
  },
};

const NOT_CHAT = /(embed|whisper|tts|dall-e|image|audio|moderation|transcribe|realtime|rerank|imagen|veo|aqa|speech)/i;

function baseUrlOf(providerId, customBaseUrl) {
  const p = PROVIDERS[providerId];
  if (!p) throw new Error(`Unknown provider: ${providerId}`);
  const url = providerId === 'custom' ? String(customBaseUrl || '').trim() : p.baseUrl;
  return url.replace(/\/+$/, '');
}

const authHeaders = (apiKey) => (apiKey ? { Authorization: `Bearer ${apiKey}` } : {});

// What went wrong, in words a user can act on. Never includes the key.
function explainHttp(status, body, providerName) {
  const detail = String(body || '').replace(/\s+/g, ' ').slice(0, 240);
  if (status === 401 || status === 403) return `${providerName} rejected the key (${status}). Check it in Settings. ${detail}`;
  if (status === 402) return `${providerName} says the account has no credit left. ${detail}`;
  if (status === 404) return `${providerName} could not find that model or address (404). ${detail}`;
  if (status === 429) return `${providerName} is rate-limiting this account, or its quota is used up (429). ${detail}`;
  return `${providerName} returned an error (${status}). ${detail}`;
}

// ----- model lists (always fetched live, never a built-in list that goes stale) -----

async function listModels({ provider, apiKey, customBaseUrl }) {
  const p = PROVIDERS[provider];
  if (p.kind === 'anthropic') {
    const client = new Anthropic({ apiKey, authToken: null });
    const out = [];
    try {
      for await (const m of client.models.list()) {
        out.push({ id: m.id, name: m.display_name || m.id, context: m.max_input_tokens || null, maxOutput: m.max_tokens || null });
      }
    } catch (err) { throw new Error(explainAnthropic(err)); }
    return out;
  }
  const base = baseUrlOf(provider, customBaseUrl);
  if (!base) throw new Error('Enter the service address first.');
  let res;
  try {
    res = await fetch(`${base}/models`, { headers: authHeaders(apiKey), signal: AbortSignal.timeout(20000) });
  } catch (err) {
    throw new Error(`Could not reach ${p.name} at ${base}: ${err.cause?.code || err.message}`);
  }
  if (!res.ok) throw new Error(explainHttp(res.status, await res.text(), p.name));
  const j = await res.json();
  const list = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
  return list
    .map((m) => ({
      id: String(m.id || m.name || ''),
      name: m.name && m.name !== m.id ? String(m.name) : String(m.id || ''),
      context: m.context_length || m.context_window || m.max_input_tokens || null,
    }))
    .filter((m) => m.id && !NOT_CHAT.test(m.id))
    .sort((a, b) => a.id.localeCompare(b.id));
}

// ----- Anthropic -----

function explainAnthropic(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'Anthropic rejected the key. Check it in Settings.';
  if (err instanceof Anthropic.PermissionDeniedError) return `Anthropic refused access for this key: ${err.message}`;
  if (err instanceof Anthropic.NotFoundError) return `Anthropic could not find that model: ${err.message}`;
  if (err instanceof Anthropic.RateLimitError) return 'Anthropic is rate-limiting this account. Wait a moment and try again.';
  if (err instanceof Anthropic.BadRequestError) return `Anthropic did not accept the request: ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return 'Could not reach Anthropic. Check the internet connection.';
  if (err instanceof Anthropic.APIError) return `Anthropic returned an error (${err.status}): ${err.message}`;
  return String(err?.message || err);
}

const parseJson = (s) => { try { const v = JSON.parse(s || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };

// Neutral history -> Anthropic messages. Assistant turns that came from Anthropic are replayed exactly
// as received (thinking blocks included, as the API requires); other turns are rebuilt from the text and
// tool calls. All results for one assistant turn go back in a single user message.
function toAnthropicMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') {
      out.push({ role: 'user', content: String(m.content || '(empty)') });
    } else if (m.role === 'assistant') {
      let content = Array.isArray(m.anthropicContent) && m.anthropicContent.length ? m.anthropicContent : null;
      if (!content) {
        content = [];
        if (m.content) content.push({ type: 'text', text: String(m.content) });
        for (const tc of m.tool_calls || []) content.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: parseJson(tc.function.arguments) });
        if (!content.length) content.push({ type: 'text', text: '(no reply)' });
      }
      out.push({ role: 'assistant', content });
    } else if (m.role === 'tool') {
      const text = String(m.content ?? '');
      const block = { type: 'tool_result', tool_use_id: m.tool_call_id, content: text || '(no output)', ...(text.startsWith('Error:') ? { is_error: true } : {}) };
      const last = out[out.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.content) && last.content.every((b) => b.type === 'tool_result')) last.content.push(block);
      else out.push({ role: 'user', content: [block] });
    }
  }
  return out;
}

const MODERN = /^claude-(fable|mythos|opus|sonnet|haiku)-5|^claude-(opus|sonnet)-4-[678]/; // adaptive thinking + effort
const HAS_SERVER_FALLBACK = /^claude-(fable-5-[12]|opus-5(-5)?|sonnet-5-5)$/;
const outputCaps = new Map();

async function outputCap(client, model) {
  if (outputCaps.has(model)) return outputCaps.get(model);
  let cap = 64000;
  try { const info = await client.models.retrieve(model); if (info.max_tokens) cap = Math.min(64000, info.max_tokens); } catch { /* keep the default */ }
  outputCaps.set(model, cap);
  return cap;
}

async function chatAnthropic({ apiKey, model, messages, tools, onDelta, signal, baseURL }) {
  const client = new Anthropic({ apiKey, authToken: null, ...(baseURL ? { baseURL } : {}) }); // the key the user entered, never one from the environment
  const system = messages[0] && messages[0].role === 'system' ? String(messages[0].content) : undefined;
  const params = {
    model,
    max_tokens: baseURL ? 64000 : await outputCap(client, model),
    cache_control: { type: 'ephemeral' }, // the long shared prefix (system prompt, earlier turns) is cached between steps
    ...(system ? { system } : {}),
    messages: toAnthropicMessages(messages),
    ...(tools && tools.length ? {
      tools: tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters,
        eager_input_streaming: true, // file contents stream as they are written, for the live view
      })),
    } : {}),
    ...(MODERN.test(model) ? { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' } } : {}),
  };
  // Models with safety classifiers can decline a request; "default" lets the API retry it on the
  // fallback model Anthropic recommends, inside the same call.
  const withFallback = HAS_SERVER_FALLBACK.test(model);

  let message;
  for (let attempt = 0; ; attempt++) {
    const stream = withFallback
      ? client.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal })
      : client.messages.stream(params, { signal });
    const toolAt = new Map(); // content block index -> { n, name }
    let n = 0;
    try {
      for await (const event of stream) {
        if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
          toolAt.set(event.index, { n: n++, name: event.content_block.name });
        } else if (event.type === 'content_block_delta') {
          const d = event.delta;
          if (d.type === 'text_delta') onDelta({ kind: 'content', text: d.text });
          else if (d.type === 'thinking_delta') onDelta({ kind: 'reasoning', text: d.thinking });
          else if (d.type === 'input_json_delta') {
            const t = toolAt.get(event.index);
            if (t) onDelta({ kind: 'tool_args', index: t.n, name: t.name, text: d.partial_json });
          }
        }
      }
      message = await stream.finalMessage();
      break;
    } catch (err) {
      if (signal?.aborted) throw err;
      // API errors are final. Anything else is a dropped connection or tool input that could not be
      // parsed, and the turn is simply asked for again (twice at most).
      if (err instanceof Anthropic.APIError && !(err instanceof Anthropic.APIConnectionError)) throw new Error(explainAnthropic(err));
      if (attempt >= 2) throw new Error(explainAnthropic(err));
    }
  }

  const u = message.usage || {};
  const usage = {
    input: u.input_tokens || 0,
    output: u.output_tokens || 0,
    cacheRead: u.cache_read_input_tokens || 0,
    cacheWrite: u.cache_creation_input_tokens || 0,
    cost: null, // Anthropic reports tokens, not money
    servedBy: message.model,
  };
  const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (message.stop_reason === 'refusal') {
    const d = message.stop_details || {};
    return { msg: { role: 'assistant', content: text }, usage, refusal: { category: d.category || null, explanation: d.explanation || '' } };
  }
  const toolUses = message.content.filter((b) => b.type === 'tool_use');
  if (message.stop_reason === 'max_tokens' && toolUses.length) {
    throw new Error('The reply hit the output limit in the middle of a file edit, so the edit was not applied. Ask for the change in smaller pieces.');
  }
  const msg = { role: 'assistant', content: text, anthropicContent: message.content };
  if (toolUses.length) {
    msg.tool_calls = toolUses.map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
  }
  return { msg, usage };
}

module.exports = { PROVIDERS, baseUrlOf, authHeaders, explainHttp, listModels, chatAnthropic, toAnthropicMessages };
