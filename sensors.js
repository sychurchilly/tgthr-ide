// Live hardware readings for the status bar: temperatures, power, GPU load and memory.
// Two hidden long-running helpers do the sampling, so nothing is spawned per reading:
//   nvidia-smi  - GPU temperature, power draw, load, memory (NVIDIA driver)
//   typeperf    - Windows thermal zones (no administrator rights needed)
// Either can be missing; whatever is available is reported.
const { spawn } = require('child_process');
const path = require('path');

const INTERVAL_S = 3;

class Sensors {
  constructor(emit) {
    this.emit = emit;
    this.children = [];
    this.data = { gpuTemp: null, power: null, gpuLoad: null, memUsed: null, memTotal: null, zones: {}, at: 0 };
  }

  snapshot() {
    const d = this.data;
    const temps = [d.gpuTemp, ...Object.values(d.zones)].filter((t) => typeof t === 'number');
    return { ...d, hottest: temps.length ? Math.max(...temps) : null };
  }

  push() {
    this.data.at = Date.now();
    this.emit(this.snapshot());
  }

  lines(child, onLine) {
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) onLine(line);
      }
    });
  }

  start() {
    if (process.platform !== 'win32') return;
    const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

    // GPU: one CSV line per device every few seconds. Devices without readings (an NPU) print [N/A].
    try {
      const smi = spawn(path.join(sys, 'nvidia-smi.exe'), [
        '--query-gpu=temperature.gpu,power.draw,utilization.gpu,memory.used,memory.total',
        '--format=csv,noheader,nounits', '-i', '0', '-l', String(INTERVAL_S), // device 0 is the GPU; the NPU reports no memory or load
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      smi.on('error', () => {});
      this.children.push(smi);
      this.lines(smi, (line) => {
        const [temp, power, load, used, total] = line.split(',').map((s) => parseFloat(s));
        if (!Number.isFinite(temp)) return;
        Object.assign(this.data, {
          gpuTemp: temp,
          power: Number.isFinite(power) ? power : null,
          gpuLoad: Number.isFinite(load) ? load : null,
          memUsed: Number.isFinite(used) ? used : null,
          memTotal: Number.isFinite(total) ? total : null,
        });
        this.push();
      });
    } catch { /* no NVIDIA driver */ }

    // Thermal zones: typeperf prints a header naming each zone, then one CSV row of Kelvin values per sample.
    try {
      const tp = spawn(path.join(sys, 'typeperf.exe'), ['\\Thermal Zone Information(*)\\Temperature', '-si', String(INTERVAL_S)],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      tp.on('error', () => {});
      this.children.push(tp);
      let names = null;
      this.lines(tp, (line) => {
        const cells = line.split('","').map((c) => c.replace(/^"|"$/g, ''));
        if (/Thermal Zone Information/i.test(line)) {
          names = cells.slice(1).map((c) => {
            const m = /Thermal Zone Information\((.*?)\)/i.exec(c);
            return m ? m[1].replace(/^\\?_?(tz|sb)\./i, '') : null;
          });
          return;
        }
        if (!names || cells.length < 2) return;
        const zones = {};
        cells.slice(1).forEach((v, i) => {
          const c = parseFloat(v) - 273.15;
          // Some zones report placeholders (0 K, or thousands of degrees): keep only believable values.
          if (names[i] && Number.isFinite(c) && c > 0 && c < 125) zones[names[i]] = Math.round(c * 10) / 10;
        });
        if (Object.keys(zones).length) { this.data.zones = zones; this.push(); }
      });
    } catch { /* typeperf not available */ }
  }

  stop() {
    for (const c of this.children) { try { c.kill(); } catch { /* already gone */ } }
    this.children = [];
  }
}

module.exports = { Sensors };
