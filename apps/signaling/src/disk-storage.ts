import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, win32 } from 'node:path';

export function safeDownloadName(path: string): string {
  if (!path || path.length > 4096 || isAbsolute(path) || win32.isAbsolute(path) || path.includes('\\') || Array.from(path).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) || /[:<>"|?*]/u.test(path)) throw new Error('Unsafe download path');
  const segments = path.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..' || /[. ]$/u.test(part) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part))) throw new Error('Unsafe download path');
  const name = basename(path);
  if (name.length > 180) throw new Error('Download name too long');
  return name;
}
export function isInsideDirectory(directory: string, path: string): boolean {
  const child = relative(resolve(directory), resolve(path));
  return !!child && child !== '..' && !child.startsWith('../') && !child.startsWith('..\\') && !isAbsolute(child);
}
export async function createDownloadPart(directory: string, path: string): Promise<string> {
  safeDownloadName(path);
  await mkdir(directory, { recursive: true });
  return join(await realpath(directory), `.lanshare-${randomUUID()}.part`);
}
export async function publishDownload(part: string, directory: string, path: string): Promise<string> {
  const name = safeDownloadName(path);
  const root = await realpath(directory);
  if (!isInsideDirectory(root, part) || await realpath(part) !== resolve(part)) throw new Error('Unsafe partial file');
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let suffix = 0; suffix < 10000; suffix++) {
    const target = join(root, suffix ? `${stem} (${suffix})${extension}` : name);
    let reservation;
    try { reservation = await open(target, 'wx', 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue; throw error; }
    await reservation.close();
    try { await rename(part, target); return target; }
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
