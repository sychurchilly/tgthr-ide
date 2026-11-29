// API keys, stored encrypted by the operating system (Windows Data Protection, macOS Keychain,
// or the Linux secret service). Keys never go in chat logs, the prompt log, or settings files.
const { safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');

class Secrets {
  constructor(file) {
    this.file = file;
    this.memory = new Map(); // used only when the system has no secure storage
  }

  secure() {
    try { return safeStorage.isEncryptionAvailable(); } catch { return false; }
  }

  readAll() {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return {}; }
  }

  has(id) {
    return this.memory.has(id) || Object.prototype.hasOwnProperty.call(this.readAll(), id);
  }

  get(id) {
    if (this.memory.has(id)) return this.memory.get(id);
    const blob = this.readAll()[id];
    if (!blob) return null;
    try { return safeStorage.decryptString(Buffer.from(blob, 'base64')); } catch { return null; }
  }

  // Returns true if the key was saved to disk, false if it could only be kept for this run.
  set(id, value) {
    const key = String(value || '').trim();
    if (!key) throw new Error('The key is empty.');
    if (!this.secure()) { this.memory.set(id, key); return false; }
    const all = this.readAll();
    all[id] = safeStorage.encryptString(key).toString('base64');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(all), { mode: 0o600 });
    this.memory.delete(id);
    return true;
  }

  remove(id) {
    this.memory.delete(id);
    const all = this.readAll();
    if (id in all) { delete all[id]; fs.writeFileSync(this.file, JSON.stringify(all), { mode: 0o600 }); }
  }
}

module.exports = { Secrets };
