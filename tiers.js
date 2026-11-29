// The local model set. There is one: it is only offered on machines with enough GPU memory to
// run it properly. Every other machine uses cloud models (see providers.js), optionally with the
// small local autocomplete model.
//
// Sizes are the download sizes in bytes; they double as an integrity check after downloading.

const LOCAL_NEEDS_GB = 28;        // GPU memory needed for the full local set
const AUTOCOMPLETE_NEEDS_GB = 3;  // GPU or shared memory needed for local autocomplete alone

const COMMON = ['-ngl', '999', '--jinja'];
const QUANT_CACHE = ['-fa', 'on', '--cache-type-k', 'q8_0', '--cache-type-v', 'q8_0'];

const ORCHESTRATOR = {
  key: 'orchestrator', label: 'Orchestrator', port: 8080,
  file: 'Qwen3-8B-Q5_K_M.gguf',
  url: 'https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/main/Qwen3-8B-Q5_K_M.gguf',
  bytes: 5851112224,
  args: [...COMMON, '-c', '32768', '--temp', '0.7', '--top-k', '20', '--top-p', '0.8', '--presence-penalty', '1.5'],
};
const CODER = {
  key: 'coder', label: 'Coder', port: 8081,
  file: 'Devstral-Small-2-24B-Instruct-2512-Q4_K_M.gguf',
  url: 'https://huggingface.co/unsloth/Devstral-Small-2-24B-Instruct-2512-GGUF/resolve/main/Devstral-Small-2-24B-Instruct-2512-Q4_K_M.gguf',
  bytes: 14334446752,
  args: [...COMMON, '-c', '32768', ...QUANT_CACHE, '--temp', '0.15'],
};
const AUTOCOMPLETE = {
  key: 'autocomplete', label: 'Autocomplete', port: 8082,
  file: 'qwen2.5-coder-1.5b-q8_0.gguf',
  url: 'https://huggingface.co/ggml-org/Qwen2.5-Coder-1.5B-Q8_0-GGUF/resolve/main/qwen2.5-coder-1.5b-q8_0.gguf',
  bytes: 1646573056,
  args: ['-ngl', '999', '-c', '8192', '-b', '1024', '-ub', '1024', '--cache-reuse', '256'],
};

const LOCAL_CONTEXT_TOKENS = 32768;

// Kept under the old name for scripts that import the full set.
const TIERS = { large: { name: 'Local', needsGB: LOCAL_NEEDS_GB, contextTokens: LOCAL_CONTEXT_TOKENS, orchestratorPort: 8080, models: [ORCHESTRATOR, CODER, AUTOCOMPLETE] } };

const canRunLocal = (gpuGB) => gpuGB >= LOCAL_NEEDS_GB;
const canRunAutocomplete = (gpuGB) => gpuGB >= AUTOCOMPLETE_NEEDS_GB;

// Which models to run, given what the machine can do and what the user chose.
function modelsFor({ gpuGB, localModels, localAutocomplete }) {
  if (localModels && canRunLocal(gpuGB)) return localAutocomplete === false ? [ORCHESTRATOR, CODER] : [ORCHESTRATOR, CODER, AUTOCOMPLETE];
  if (localAutocomplete && canRunAutocomplete(gpuGB)) return [AUTOCOMPLETE];
  return [];
}

const totalBytes = (models) => models.reduce((n, m) => n + m.bytes, 0);

module.exports = { TIERS, LOCAL_NEEDS_GB, AUTOCOMPLETE_NEEDS_GB, LOCAL_CONTEXT_TOKENS, ORCHESTRATOR, CODER, AUTOCOMPLETE, canRunLocal, canRunAutocomplete, modelsFor, totalBytes };
