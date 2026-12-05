import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { protectDownloadPart, releaseDownloadPart } from './temp-cleanup.js';
export { cleanupTempFiles, createStagingDirectory, releaseDownloadPart } from './temp-cleanup.js';

function truncateName(value: string, bytes: number): string {
  let result = '';
  for (const character of value) { if (Buffer.byteLength(result + character) > bytes) break; result += character; }
  return result;
}
export function safeDownloadName(path: string): string {
  if (!path || path.length > 4096 || isAbsolute(path) || win32.isAbsolute(path) || /^[A-Za-z]:/u.test(path) || path.includes('\\') || Array.from(path).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw new Error('Unsafe download path');
  const segments = path.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..' || /^[. ]+$/u.test(part))) throw new Error('Unsafe download path');
  let name = basename(path).replace(/[<>:"/\\|?*]/gu, '_').replace(/[. ]+$/u, '');
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/iu.test(name)) name = `_${name}`;
  const extension = truncateName(extname(name), 40);
  const stem = name.slice(0, name.length - extname(name).length);
  name = truncateName(stem, 200 - Buffer.byteLength(extension)) + extension;
  return name || 'download';
}
export function isInsideDirectory(directory: string, path: string): boolean {
  const child = relative(resolve(directory), resolve(path));
  return !!child && child !== '..' && !child.startsWith('../') && !child.startsWith('..\\') && !isAbsolute(child);
}
export async function createDownloadPart(directory: string, path: string): Promise<string> {
  safeDownloadName(path);
  await mkdir(directory, { recursive: true });
  const part = join(await realpath(directory), `.lanshare-${randomUUID()}.part`);
  await protectDownloadPart(part); return part;
}
export async function publishDownload(part: string, directory: string, path: string): Promise<string> {
  const name = safeDownloadName(path);
  const root = await realpath(directory);
  if (!isInsideDirectory(root, part) || await realpath(part) !== resolve(part)) throw new Error('Unsafe partial file');
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let suffix = 0; suffix < 10000; suffix++) {
    const label = suffix ? ` (${suffix})` : '';
    const target = join(root, truncateName(stem, 200 - Buffer.byteLength(extension + label)) + label + extension);
    let reservation;
    try { reservation = await open(target, 'wx', 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue; throw error; }
    await reservation.close();
    try { await rename(part, target); await releaseDownloadPart(part); return target; }
    catch (error) { await rm(target, { force: true }); throw error; }
  }
  throw new Error('Too many filename collisions');
}
export async function hashDiskFile(path: string, signal?: AbortSignal): Promise<string> {
  const digest = createHash('sha256');
  const stream = createReadStream(path, { highWaterMark: 256 * 1024, ...(signal ? { signal } : {}) });
  for await (const chunk of stream) digest.update(chunk as Buffer);
  return digest.digest('hex');
}
