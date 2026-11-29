// Things that differ from machine to machine: how much GPU memory there is, and git status.
const { execFile } = require('child_process');
const os = require('os');
const path = require('path');

const run = (file, args, opts = {}) => new Promise((resolve) => {
  execFile(file, args, { windowsHide: true, timeout: 6000, maxBuffer: 4 * 1024 * 1024, ...opts }, (err, stdout) => resolve(err ? null : String(stdout)));
});

// How much memory the GPU can use for models, in GB, and where that figure came from.
async function detectGpuMemory() {
  const ramGB = os.totalmem() / 1024 ** 3;
  if (process.platform === 'darwin') {
    // Macs share one pool of memory between the system and the GPU.
    return process.arch === 'arm64'
      ? { gb: ramGB * 0.7, source: `Apple Silicon, ${Math.round(ramGB)} GB memory shared with the system` }
      : { gb: Math.min(ramGB * 0.3, 6), source: 'Intel Mac: models run mostly on the processor and will be slow' };
  }
  if (process.platform === 'win32') {
    const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const smi = await run(path.join(sys, 'nvidia-smi.exe'), ['--query-gpu=memory.total', '--format=csv,noheader,nounits', '-i', '0']);
    const mib = smi ? parseFloat(smi) : NaN;
    if (Number.isFinite(mib) && mib > 0) return { gb: mib / 1024, source: 'NVIDIA driver' };
    // Any other graphics card: the driver records its dedicated memory in the registry.
    const ps = await run(path.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command',
      "(Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue | ForEach-Object { $_.'HardwareInformation.qwMemorySize' } | Measure-Object -Maximum).Maximum"]);
    const bytes = ps ? parseFloat(ps) : NaN;
    if (Number.isFinite(bytes) && bytes > 1024 ** 3) return { gb: bytes / 1024 ** 3, source: 'graphics card' };
  }
  // No dedicated GPU found: integrated graphics borrow from system memory.
  return { gb: Math.min(ramGB * 0.45, 12), source: `no dedicated graphics card found; sharing ${Math.round(ramGB)} GB of system memory` };
}

// Changed files in a git repository: { "path/to/file": "M" | "A" | "D" }. Empty if the folder is not a repository.
async function gitStatus(root) {
  const out = await run('git', ['status', '--porcelain', '-uall'], { cwd: root });
  const map = {};
  if (!out) return map;
  for (const line of out.split('\n')) {
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    let file = line.slice(3).trim();
    if (file.includes(' -> ')) file = file.split(' -> ')[1];
    file = file.replace(/^"|"$/g, '');
    map[file] = code.includes('?') || code.includes('A') ? 'A' : code.includes('D') ? 'D' : 'M';
  }
  return map;
}

module.exports = { detectGpuMemory, gitStatus };
