import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { listPackage, statFile } = require('@electron/asar');
const archive = 'release/win-unpacked/resources/app.asar';
const entries = listPackage(archive);
for (const entry of entries) {
  assert.equal(statFile(archive, entry.replace(/^[/\\]/u, ''), false).link, undefined, `Unexpected ASAR symlink: ${entry}`);
  assert.doesNotMatch(entry, /node_modules[/\\]@lantern/u);
}
for (const file of ['main.mjs', 'preload.cjs', 'server.mjs']) assert.ok(entries.some((entry) => entry.replaceAll('\\', '/').endsWith(`/dist/${file}`)), `Missing ${file}`);
assert.match(await readFile('release/win-unpacked/resources/client/index.html', 'utf8'), /<html/u);
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
assert.ok((await stat(`release/LanShare-v${version}-win-x64.exe`)).size > 0);
process.stdout.write('Portable EXE, client resources and symlink-free ASAR verified');
