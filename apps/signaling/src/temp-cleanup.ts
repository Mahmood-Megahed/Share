import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const active = new Set<string>();
export interface TempCleanupResult { reclaimedBytes: number; removedFiles: number; failedFiles: number; }
export interface TempCleanupOptions { downloadsDirectories?: readonly string[]; stagingDirectory?: string; now?: number; }
async function lease(path: string): Promise<void> { await writeFile(path, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 }); }
export async function protectDownloadPart(path: string): Promise<void> {
  active.add(resolve(path));
  try { await lease(`${path}.lease.json`); } catch (error) { active.delete(resolve(path)); throw error; }
}
export async function releaseDownloadPart(path: string): Promise<void> {
  await rm(`${path}.lease.json`, { force: true }); active.delete(resolve(path));
}
export async function createStagingDirectory(prefix: 'lantern-stream-' | 'lantern-drop-'): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  try { await lease(join(directory, '.lanshare-lease.json')); return directory; }
  catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
}
async function liveLease(path: string): Promise<boolean> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as { pid?: unknown };
    if (!Number.isSafeInteger(value.pid) || Number(value.pid) <= 0) return true;
    try { process.kill(Number(value.pid), 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
  } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}
async function validJournal(path: string, part: string, now: number): Promise<boolean> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as { part?: unknown; expiresAt?: unknown };
    return value.part === basename(part) && typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt) && value.expiresAt > now;
  } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError); }
}
async function entries(directory: string) {
  try { return await readdir(directory, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
let pending: Promise<unknown> = Promise.resolve();
export function cleanupTempFiles(options: TempCleanupOptions = {}): Promise<TempCleanupResult> {
  const operation = pending.then(() => collect(options));
  pending = operation.catch(() => undefined); return operation;
}
async function collect(options: TempCleanupOptions): Promise<TempCleanupResult> {
  const now = options.now ?? Date.now(); const cutoff = now - MAX_AGE_MS;
  const result: TempCleanupResult = { reclaimedBytes: 0, removedFiles: 0, failedFiles: 0 };
  for (const directory of new Set(options.downloadsDirectories ?? [])) {
    for (const entry of await entries(directory)) {
      if (!entry.isFile() || !/^\.lanshare-[A-Za-z0-9-]+\.part$/u.test(entry.name)) continue;
      const path = join(directory, entry.name);
      try {
        const info = await lstat(path);
        if (!info.isFile() || info.mtimeMs >= cutoff || active.has(resolve(path)) || await liveLease(`${path}.lease.json`) || await validJournal(`${path}.journal.json`, path, now)) continue;
        await rm(path); result.reclaimedBytes += info.size; result.removedFiles++;
        await rm(`${path}.lease.json`, { force: true });
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') result.failedFiles++; }
    }
  }
  const staging = options.stagingDirectory ?? tmpdir();
  for (const entry of await entries(staging)) {
    if (!entry.isDirectory() || !/^lantern-(stream|drop)-[A-Za-z0-9_-]+$/u.test(entry.name)) continue;
    const directory = join(staging, entry.name);
    try {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.mtimeMs >= cutoff || await liveLease(join(directory, '.lanshare-lease.json'))) continue;
      let bytes = 0; let count = 0; let preserve = false;
      for (const child of await entries(directory)) {
        const path = join(directory, child.name); const file = await lstat(path);
        if (!file.isFile() || file.mtimeMs >= cutoff || active.has(resolve(path)) || await validJournal(`${path}.journal.json`, path, now)) { preserve = true; break; }
        bytes += file.size; count++;
      }
      if (preserve) continue;
      await rm(directory, { recursive: true, force: true }); result.reclaimedBytes += bytes; result.removedFiles += count;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') result.failedFiles++; }
  }
  return result;
}
