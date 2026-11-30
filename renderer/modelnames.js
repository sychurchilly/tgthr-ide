'use strict';
// Clean display names for models. Providers identify models by technical ids such as
// "claude-opus-5-5-20260301" or "models/gemini-2.5-flash-lite"; people should see "Claude Opus 5.5"
// and "Gemini 2.5 Flash Lite". When a provider supplies its own display name, that is used.

const NAME_WORDS = {
  gpt: 'GPT', chatgpt: 'ChatGPT', claude: 'Claude', gemini: 'Gemini', gemma: 'Gemma', llama: 'Llama', qwen: 'Qwen', qwq: 'QwQ',
  mistral: 'Mistral', mixtral: 'Mixtral', codestral: 'Codestral', devstral: 'Devstral', ministral: 'Ministral', pixtral: 'Pixtral',
  deepseek: 'DeepSeek', grok: 'Grok', glm: 'GLM', kimi: 'Kimi', phi: 'Phi', nova: 'Nova', command: 'Command', sonar: 'Sonar',
  inkling: 'Inkling', hermes: 'Hermes', minimax: 'MiniMax', ernie: 'ERNIE', yi: 'Yi', jamba: 'Jamba', granite: 'Granite',
  opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', fable: 'Fable', mythos: 'Mythos',
  pro: 'Pro', flash: 'Flash', lite: 'Lite', ultra: 'Ultra', mini: 'mini', nano: 'nano', turbo: 'Turbo', max: 'Max', plus: 'Plus',
  coder: 'Coder', code: 'Code', codex: 'Codex', instruct: 'Instruct', chat: 'Chat', vision: 'Vision', thinking: 'Thinking', reasoner: 'Reasoner',
  small: 'Small', medium: 'Medium', large: 'Large', preview: 'Preview', exp: 'Experimental', experimental: 'Experimental', fast: 'Fast', high: 'High', low: 'Low',
  r1: 'R1', v3: 'V3', oss: 'OSS', it: '',
};

function cleanModelName(id, given) {
  const raw = String(id || '').trim();
  // A real display name from the provider wins. OpenRouter prefixes the maker ("Anthropic: Claude ..."): drop it.
  const g = String(given || '').trim();
  if (g && g !== raw && !/^[a-z0-9._:/@-]+$/.test(g)) return g.replace(/^[^:]{2,24}:\s+/, '');
  if (!raw) return '';

  let s = raw.replace(/\.gguf$/i, '');
  s = s.slice(s.lastIndexOf('/') + 1);                              // "anthropic/claude-..." , "models/gemini-..."
  const tag = /:(free|beta|thinking|extended|nitro|online)$/i.exec(s); // OpenRouter variants
  s = s.replace(/:(\d+(?:\.\d+)?[bkm])$/i, '-$1');               // "llama3.1:8b" keeps its size
  s = s.replace(/:[\w.-]+$/, '').replace(/@[\w.-]+$/, '');
  s = s.replace(/[-_.](?:UD[-_])?(?:Q\d\w*|IQ\d\w*|F16|F32|BF16|fp\d+|\d+bit|GGUF|AWQ|MLX)(?:[-_.]\w+)*$/i, ''); // file quantisation
  s = s.replace(/[-_](?:20\d{2}[-_]?\d{2}[-_]?\d{2}|\d{8}|\d{4}|latest|v\d+:\d+)$/i, '');                        // date stamps, "-latest"
  s = s.replace(/[-_](\d{2})[-_](\d{2})$/, '');                                                                  // "-05-20"

  // Claude: "claude-opus-5-5" and the older "claude-3-5-sonnet".
  let m = /^claude[-_](opus|sonnet|haiku|fable|mythos)[-_](\d+)(?:[-_.](\d+))?(.*)$/i.exec(s);
  if (m) s = `claude ${m[1]} ${m[2]}${m[3] ? `.${m[3]}` : ''}${m[4]}`;
  m = /^claude[-_](\d+)(?:[-_.](\d+))?[-_](opus|sonnet|haiku)(.*)$/i.exec(s);
  if (m) s = `claude ${m[1]}${m[2] ? `.${m[2]}` : ''} ${m[3]}${m[4]}`;

  const words = s.split(/[-_\s]+/).filter(Boolean).map((w) => {
    const k = w.toLowerCase();
    if (k in NAME_WORDS) return NAME_WORDS[k];
    if (/^\d+(\.\d+)?[bkm]$/i.test(w)) return w.toUpperCase();          // sizes: 8b -> 8B
    if (/^o\d$/i.test(w)) return w.toLowerCase();                      // o3, o4
    if (/^[a-z]\d+(\.\d+)?$/i.test(w) && w.length <= 4) return w.toUpperCase(); // k2, r1, v3
    if (/^[a-z]+\d/i.test(w)) {                                          // qwen3, gpt4o, llama3.1
      const a = /^([a-z]+)(.*)$/i.exec(w);
      const head = NAME_WORDS[a[1].toLowerCase()] || (a[1][0].toUpperCase() + a[1].slice(1));
      return head + a[2];
    }
    return /^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w;
  }).filter(Boolean);

  // "GPT 5.5" reads as "GPT-5.5"; the same for ChatGPT.
  let out = words.join(' ').replace(/^(GPT|ChatGPT) (\S+)/, '$1-$2').replace(/^(o\d) (mini|pro|nano)\b/i, '$1-$2');
  if (tag) out += ` (${tag[1].toLowerCase()})`;
  return out || raw;
}

window.cleanModelName = cleanModelName;
if (typeof module !== 'undefined') module.exports = { cleanModelName };
