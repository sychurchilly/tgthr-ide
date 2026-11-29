// Downloads the llama.cpp build for one platform into ../llama-bin/<os>-<arch>, where the
// installer build picks it up. Usage: node scripts/fetch-llama.js <win|mac|linux> <x64|arm64>
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TAG = 'b12774';
const BASE = `https://github.com/ggml-org/llama.cpp/releases/download/${TAG}`;
const ASSETS = {
  'win-x64': [`llama-${TAG}-bin-win-vulkan-x64.zip`],
  // Windows on Arm with an NVIDIA GPU: the CUDA build plus its runtime libraries.
  'win-arm64': [`llama-${TAG}-bin-win-cuda-13.5-arm64.zip`, 'cudart-llama-bin-win-cuda-13.5-arm64.zip'],
  'mac-arm64': [`llama-${TAG}-bin-macos-arm64.tar.gz`],
  'mac-x64': [`llama-${TAG}-bin-macos-x64.tar.gz`],
  'linux-x64': [`llama-${TAG}-bin-ubuntu-vulkan-x64.tar.gz`],
  'linux-arm64': [`llama-${TAG}-bin-ubuntu-vulkan-arm64.tar.gz`],
};

const [target, arch] = process.argv.slice(2);
const key = `${target}-${arch}`;
if (!ASSETS[key]) { console.error(`Unknown platform "${key}". Known: ${Object.keys(ASSETS).join(', ')}`); process.exit(1); }

const dest = path.resolve(__dirname, '..', '..', 'llama-bin', key);
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-'));
fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });

const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });

// Find the folder that holds the server program inside an unpacked archive.
function findServerDir(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const found = findServerDir(p); if (found) return found; }
    else if (e.name === 'llama-server' || e.name === 'llama-server.exe') return dir;
  }
  return null;
}

ASSETS[key].forEach((asset, i) => {
  const file = path.join(work, asset);
  const out = path.join(work, `unpacked-${i}`);
  fs.mkdirSync(out);
  console.log(`Downloading ${asset}`);
  run('curl', ['-sSL', '--fail', '--retry', '3', '-o', file, `${BASE}/${asset}`]);
  if (asset.endsWith('.zip')) {
    if (process.platform === 'win32') run('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${file}' -DestinationPath '${out}' -Force`]);
    else run('unzip', ['-q', file, '-d', out]);
  } else {
    run('tar', ['-xzf', file, '-C', out]);
  }
  // The first archive holds the server; later ones are extra libraries that sit beside it.
  const from = i === 0 ? findServerDir(out) : out;
  if (!from) { console.error('llama-server was not found in the archive.'); process.exit(1); }
  if (process.platform === 'win32') {
    for (const name of fs.readdirSync(from)) {
      const src = path.join(from, name);
      if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(dest, name));
    }
  } else {
    run('cp', ['-R', `${from}/.`, dest]); // keeps the links between library versions intact
  }
});

if (process.platform !== 'win32') {
  const server = path.join(dest, 'llama-server');
  if (fs.existsSync(server)) fs.chmodSync(server, 0o755);
}
// Only the server and the libraries it loads are needed.
for (const name of fs.readdirSync(dest)) {
  if (/^llama-(?!server)[\w-]+(\.exe)?$/.test(name) && !/\.(dll|so|dylib)/.test(name) && name !== 'llama-server.exe') fs.rmSync(path.join(dest, name), { force: true });
}
fs.rmSync(work, { recursive: true, force: true });
console.log(`Ready: ${dest} (${fs.readdirSync(dest).length} files)`);
