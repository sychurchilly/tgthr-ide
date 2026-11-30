// The local model sets. Each pairs the classifier (which rewrites the user's message into a clear
// prompt) with a coder model, plus a small model for autocomplete. A set is only offered on a
// machine with enough GPU memory to run it; every other machine uses cloud models (providers.js).
//
//   swift    - Devstral coder.        Quicker per task.                         needs about 28 GB
//   thorough - Inkling 2 Mini coder.  Checks its own work, slower per task.     needs about 32 GB
//
// Sizes are the download sizes in bytes; they double as an integrity check after downloading.

const AUTOCOMPLETE_NEEDS_GB = 3; // GPU or shared memory needed for local autocomplete alone
const LOCAL_CONTEXT_TOKENS = 32768; // the coder's context in both sets

const COMMON = ['-ngl', '999', '--jinja'];
const QUANT_CACHE = ['-fa', 'on', '--cache-type-k', 'q8_0', '--cache-type-v', 'q8_0'];

// The classifier only ever rewrites one prompt at a time, so it gets a small context: that frees
// several GB of GPU memory for the coder.
const ORCHESTRATOR = {
  key: 'orchestrator', label: 'Classifier', displayName: 'Qwen3 8B', port: 8080,
  file: 'Qwen3-8B-Q5_K_M.gguf',
  url: 'https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/main/Qwen3-8B-Q5_K_M.gguf',
  bytes: 5851112224,
  args: [...COMMON, '-c', '12288', '--temp', '0.7', '--top-k', '20', '--top-p', '0.8', '--presence-penalty', '1.5'],
};
const DEVSTRAL = {
  key: 'coder', label: 'Coder', displayName: 'Devstral Small 2', port: 8081,
  file: 'Devstral-Small-2-24B-Instruct-2512-Q4_K_M.gguf',
  url: 'https://huggingface.co/unsloth/Devstral-Small-2-24B-Instruct-2512-GGUF/resolve/main/Devstral-Small-2-24B-Instruct-2512-Q4_K_M.gguf',
  bytes: 14334446752,
  args: [...COMMON, '-c', String(LOCAL_CONTEXT_TOKENS), ...QUANT_CACHE, '--temp', '0.15'],
};
const INKLING = {
  key: 'coder', label: 'Coder', displayName: 'Inkling 2 Mini', port: 8081,
  file: 'Inkling-2-Mini-UD-Q4_K_M.gguf',
  url: 'https://huggingface.co/unsloth/Inkling-2-Mini-GGUF/resolve/main/Inkling-2-Mini-UD-Q4_K_M.gguf',
  bytes: 16610544608,
  args: [...COMMON, '-c', String(LOCAL_CONTEXT_TOKENS), ...QUANT_CACHE, '--temp', '0.15'],
};
const AUTOCOMPLETE = {
  key: 'autocomplete', label: 'Autocomplete', displayName: 'Qwen2.5 Coder 1.5B', port: 8082,
  file: 'qwen2.5-coder-1.5b-q8_0.gguf',
  url: 'https://huggingface.co/ggml-org/Qwen2.5-Coder-1.5B-Q8_0-GGUF/resolve/main/qwen2.5-coder-1.5b-q8_0.gguf',
  bytes: 1646573056,
  args: ['-ngl', '999', '-c', '8192', '-b', '1024', '-ub', '1024', '--cache-reuse', '256'],
};

const LOCAL_SETS = {
  swift: {
    name: 'Swift',
    needsGB: 28,
    coderName: 'Devstral Small 2',
    summary: 'Classifier + Devstral. Quicker per task.',
    short: 'Runs locally. Faster and lighter.',
    models: [ORCHESTRATOR, DEVSTRAL, AUTOCOMPLETE],
  },
  thorough: {
    name: 'Thorough',
    needsGB: 32,
    coderName: 'Inkling 2 Mini',
    short: 'Runs locally. Most accurate; slower, and uses most of a 32 GB GPU.',
    summary: 'Classifier + Inkling 2 Mini. Checks its own work and wrote more correct code in testing, but takes longer per task and uses nearly all of a 32 GB GPU.',
    models: [ORCHESTRATOR, INKLING, AUTOCOMPLETE],
  },
};
const LOCAL_NEEDS_GB = Math.min(...Object.values(LOCAL_SETS).map((s) => s.needsGB));

// Kept under the old name for scripts that import the original set.
const TIERS = { large: { name: 'Swift', needsGB: LOCAL_SETS.swift.needsGB, contextTokens: LOCAL_CONTEXT_TOKENS, orchestratorPort: 8080, models: LOCAL_SETS.swift.models } };

const fits = (setId, gpuGB) => !!LOCAL_SETS[setId] && gpuGB >= LOCAL_SETS[setId].needsGB;
const canRunLocal = (gpuGB) => gpuGB >= LOCAL_NEEDS_GB;
const canRunAutocomplete = (gpuGB) => gpuGB >= AUTOCOMPLETE_NEEDS_GB;

// The best option this machine can run: the most capable local set that fits, otherwise cloud.
function recommended(gpuGB) {
  if (fits('thorough', gpuGB)) return 'thorough';
  if (fits('swift', gpuGB)) return 'swift';
  return 'cloud';
}

// The set to actually use: the chosen one if it fits, otherwise the largest that does.
function resolveSet(localSet, gpuGB) {
  if (fits(localSet, gpuGB)) return localSet;
  if (fits('swift', gpuGB)) return 'swift';
  return null;
}

// Which models to run, given what the machine can do and what the user chose.
function modelsFor({ gpuGB, localModels, localAutocomplete, localSet }) {
  const id = localModels ? resolveSet(localSet, gpuGB) : null;
  if (id) return LOCAL_SETS[id].models.filter((m) => m.key !== 'autocomplete' || localAutocomplete !== false);
  if (localAutocomplete && canRunAutocomplete(gpuGB)) return [AUTOCOMPLETE];
  return [];
}

const totalBytes = (models) => models.reduce((n, m) => n + m.bytes, 0);

module.exports = {
  TIERS, LOCAL_SETS, LOCAL_NEEDS_GB, AUTOCOMPLETE_NEEDS_GB, LOCAL_CONTEXT_TOKENS, ORCHESTRATOR, DEVSTRAL, INKLING, AUTOCOMPLETE,
  fits, canRunLocal, canRunAutocomplete, recommended, resolveSet, modelsFor, totalBytes,
};
