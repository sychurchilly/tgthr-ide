// In-app updates: find a newer release on the project's GitHub page, download the installer for
// this computer, check it arrived intact, and start it.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

function isNewer(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); }
  return false;
}

// The installer file for this kind of computer, by the names the build gives them.
function assetFor(assets, platform, arch) {
  const want = platform === 'win32' ? new RegExp(`-win-${arch}\\.exe$`)
    : platform === 'darwin' ? new RegExp(`-mac-${arch}\\.dmg$`)
      : arch === 'x64' ? /-linux-x86_64\.AppImage$/ : new RegExp(`-linux-${arch}\\.AppImage$`);
  const a = (assets || []).find((x) => want.test(String(x.name || '')));
  if (!a) return null;
  const sha = /^sha256:([0-9a-f]{64})$/i.exec(String(a.digest || ''));
  return { name: a.name, bytes: a.size, url: a.browser_download_url, sha256: sha ? sha[1].toLowerCase() : null };
}

// Returns { current, latest, newer, url, asset } or throws with a plain message.
async function check(slug, current, platform = process.platform, arch = process.arch) {
  if (!slug) throw new Error('This build does not know where its releases are published.');
  let r;
  try {
    r = await fetch(`https://api.github.com/repos/${slug}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(10000) });
  } catch { throw new Error('Could not reach GitHub. Check the internet connection and try again.'); }
  if (r.status === 404) throw new Error('No releases have been published yet.');
  if (r.status === 403 || r.status === 429) throw new Error('GitHub is limiting requests from this network right now. Try again in a few minutes.');
  if (!r.ok) throw new Error(`GitHub answered with an error (${r.status}).`);
  const j = await r.json();
  const latest = String(j.tag_name || '').replace(/^v/, '');
  return {
    current,
    latest,
    newer: !!latest && isNewer(latest, current),
    url: String(j.html_url || `https://github.com/${slug}/releases/latest`),
    published: j.published_at || null,
    asset: assetFor(j.assets, platform, arch),
  };
}

const sha256Of = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
});

// Downloads the installer into dir, reporting bytes received. Resumes a partial download.
async function download(asset, dir, onProgress, signal) {
  fs.mkdirSync(dir, { recursive: true });
  // Keep only the file being fetched: old installers are large.
  for (const f of fs.readdirSync(dir)) if (f !== asset.name && f !== `${asset.name}.part`) fs.rmSync(path.join(dir, f), { force: true, recursive: true });
  const dest = path.join(dir, path.basename(asset.name));
  const part = `${dest}.part`;
  const sizeOf = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
  const verify = async (f) => sizeOf(f) === asset.bytes && (!asset.sha256 || (await sha256Of(f)) === asset.sha256);

  if (await verify(dest)) return dest; // already downloaded
  fs.rmSync(dest, { force: true });
  if (sizeOf(part) > asset.bytes) fs.rmSync(part, { force: true });

  if (sizeOf(part) < asset.bytes) {
    const winCurl = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe');
    const curl = process.platform !== 'win32' ? 'curl' : fs.existsSync(winCurl) ? winCurl : 'curl.exe';
    const child = spawn(curl, ['-L', '--fail', '--silent', '--show-error', '-C', '-', '--retry', '4', '--retry-delay', '3', '-o', part, asset.url],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let errText = '';
    child.stderr.on('data', (d) => { errText += d; });
    const onAbort = () => { try { child.kill(); } catch { /* already gone */ } };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setInterval(() => onProgress(sizeOf(part), asset.bytes), 500);
    const code = await new Promise((resolve) => {
      child.once('exit', (c) => resolve(c));
      child.once('error', (e) => { errText += e.message; resolve(-1); });
    });
    clearInterval(timer);
    signal?.removeEventListener('abort', onAbort);
    if (signal?.aborted) throw new Error('The download was cancelled. It will pick up where it left off next time.');
    if (code !== 0) throw new Error(/ENOENT/.test(errText) ? 'The download needs a program called curl, which is not installed on this computer. Install curl, or download the update from the release page.' : `The download failed: ${errText.trim().slice(0, 200) || `curl exited with code ${code}`}`);
  }
  onProgress(sizeOf(part), asset.bytes);
  if (!(await verify(part))) {
    fs.rmSync(part, { force: true });
    throw new Error('The downloaded file did not match the published one, so it was removed. Try again.');
  }
  fs.renameSync(part, dest);
  return dest;
}

// Starts the downloaded installer. Returns what happens next, so the app can act on it:
//   'quit'   - the installer is running and will reopen Spark; the app should close now
//   'manual' - the file has been opened for the user to finish by hand
async function install(file, { shell, appImagePath } = {}) {
  if (process.platform === 'win32') {
    // Silent install over the current copy, then start Spark again.
    // Wait to see that the installer really started before telling the app to close: if Windows or
    // an antivirus program blocks it, the app must stay open and say so.
    await new Promise((resolve, reject) => {
      let child;
      try { child = spawn(file, ['/S', '--force-run', '--updated'], { detached: true, stdio: 'ignore' }); } catch (e) { return reject(new Error(`Windows did not allow the installer to run (${e.message}).`)); }
      child.once('error', (e) => reject(new Error(`Windows did not allow the installer to run (${e.message}). Download it from the release page instead.`)));
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    return { next: 'quit' };
  }
  if (process.platform === 'linux' && appImagePath) {
    fs.chmodSync(file, 0o755);
    fs.copyFileSync(file, `${appImagePath}.new`);
    fs.chmodSync(`${appImagePath}.new`, 0o755);
    fs.renameSync(`${appImagePath}.new`, appImagePath); // replace the running AppImage in place
    return { next: 'relaunch' };
  }
  // macOS (and Linux when not run from an AppImage): open the file for the user to finish.
  if (process.platform === 'linux') { shell.showItemInFolder(file); return { next: 'manual', message: 'The new version has been downloaded. It is shown in your file manager: replace your current Spark file with it.' }; }
  const err = await shell.openPath(file);
  if (err) throw new Error(err);
  return { next: 'manual', message: 'The new version has been opened. Close Spark, then drag the new Spark into Applications to replace the old one.' };
}

module.exports = { isNewer, assetFor, check, download, install };
