// Builds the package for the Microsoft Store (MSIX/AppX). Microsoft signs it when it is published,
// so no certificate is needed here.
//
// The three values below come from Partner Center after the app's name has been reserved
// (Product identity page). Give them as environment variables:
//   STORE_IDENTITY_NAME   "Package/Identity/Name"            for example 12345Publisher.TGTHR
//   STORE_PUBLISHER       "Package/Identity/Publisher"       for example CN=01234567-89AB-CDEF-0123-456789ABCDEF
//   STORE_PUBLISHER_NAME  "Package/Properties/PublisherDisplayName"
// Usage: node scripts/build-store.js [x64|arm64]

const { spawnSync } = require('child_process');
const path = require('path');

const need = ['STORE_IDENTITY_NAME', 'STORE_PUBLISHER', 'STORE_PUBLISHER_NAME'];
const missing = need.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing: ${missing.join(', ')}.\nThese come from Partner Center > your app > Product identity. See the comment at the top of this file.`);
  process.exit(1);
}
if (!/^CN=/.test(process.env.STORE_PUBLISHER)) { console.error('STORE_PUBLISHER must look like CN=XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX.'); process.exit(1); }

const arch = ['x64', 'arm64'].includes(process.argv[2]) ? process.argv[2] : (process.arch === 'arm64' ? 'arm64' : 'x64');
const fetch = spawnSync(process.execPath, [path.join(__dirname, 'fetch-llama.js'), 'win', arch], { stdio: 'inherit' });
if (fetch.status !== 0) process.exit(fetch.status || 1);

const cli = path.join(__dirname, '..', 'node_modules', 'electron-builder', 'cli.js');
const r = spawnSync(process.execPath, [cli, '--win', 'appx', `--${arch}`, '--publish', 'never',
  `-c.appx.identityName=${process.env.STORE_IDENTITY_NAME}`,
  `-c.appx.publisher=${process.env.STORE_PUBLISHER}`,
  `-c.appx.publisherDisplayName=${process.env.STORE_PUBLISHER_NAME}`,
], { stdio: 'inherit', cwd: path.join(__dirname, '..') });
process.exit(r.status || 0);
