import { looseBatchFolder, safeRelativePath } from '@lantern/protocol';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { protectDownloadPart, releaseDownloadPart } from './temp-cleanup.js';
export { cleanupTempFiles, createStagingDirectory, releaseDownloadPart } from './temp-cleanup.js';

function truncateName(value: string, bytes: number, units = 180): string {
  let result = '';
  for (const character of value) { if (Buffer.byteLength(result + character) > bytes || result.length + character.length > units) break; result += character; }
  return result;
}
export function safeDownloadName(path: string): string { return basename(safeRelativePath(path)); }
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
export type DuplicatePolicy = 'auto-rename' | 'skip-identical';
export async function identicalDownload(directory: string, path: string, size: string, sha256: string): Promise<string | undefined> {
  const root = await realpath(directory);
  const target = join(root, safeRelativePath(path));
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || !isInsideDirectory(root, target) || await realpath(target) !== resolve(target) || String(info.size) !== size) return undefined;
    return await hashDiskFile(target) === sha256 ? target : undefined;
  } catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined; throw error; }
}
export async function publishDownload(part: string, directory: string, path: string, policy: DuplicatePolicy = 'auto-rename', digest?: { size: string; sha256: string }): Promise<string> {
  const name = safeDownloadName(path);
  const root = await realpath(directory);
  if (!isInsideDirectory(root, part) || await realpath(part) !== resolve(part)) throw new Error('Unsafe partial file');
  if (policy === 'skip-identical' && digest) {
    const existing = await identicalDownload(root, path, digest.size, digest.sha256);
    if (existing) { await rm(part); await releaseDownloadPart(part); return existing; }
  }
  const parent = dirname(safeRelativePath(path));
  const directoryPath = parent === '.' ? root : await safeSubdirectory(root, parent);
  const rawExtension = extname(name);
  const extension = truncateName(rawExtension, 40);
  const stem = name.slice(0, name.length - rawExtension.length);
  for (let suffix = 0; suffix < 10000; suffix++) {
    const label = suffix ? ` (${suffix})` : '';
    const target = join(directoryPath, truncateName(stem, 200 - Buffer.byteLength(extension + label)) + label + extension);
    let reservation;
    try { reservation = await open(target, 'wx', 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue; throw error; }
    await reservation.close();
    try { await rename(part, target); await releaseDownloadPart(part); return target; }
    catch (error) { await rm(target, { force: true }); throw error; }
  }
  throw new Error('Too many filename collisions');
}
async function safeSubdirectory(root: string, relativePath: string): Promise<string> {
  let directory = root;
  for (const segment of safeRelativePath(relativePath).split('/')) {
    directory = join(directory, segment);
    try { await mkdir(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== directory || !isInsideDirectory(root, directory)) throw new Error('Unsafe download directory');
  }
  return directory;
}
export type ReceiveOrganization = 'off' | 'sender' | 'type';
export function receiveOrganization(value: unknown): ReceiveOrganization { return value === 'sender' || value === 'type' ? value : 'off'; }
function senderFolder(value: string): string {
  const clean = truncateName(value.normalize('NFC').replace(/[<>:"/\\|?*⁄∕⧸／＼\p{Cc}\p{Cf}\uD800-\uDFFF]/gu, '').replace(/^[.\s]+/gu, ''), 160, 100).replace(/[.\s]+$/gu, '') || 'Device';
  return /^(con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/iu.test(clean) ? `_${clean}` : clean;
}
function fileCategory(path: string): string {
  const extension = extname(path).slice(1).toLowerCase();
  for (const [category, extensions] of Object.entries({ Images: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'heic', 'avif', 'tiff'], Videos: ['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v'], Audio: ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a'], Documents: ['pdf', 'txt', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'md', 'epub', 'odt'], Archives: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'] })) if (extensions.includes(extension)) return category;
  return 'Other';
}
export class DownloadLayout {
  private senderLayout: Promise<DownloadLayout> | undefined;
  private readonly roots = new Map<string, Promise<string>>();
  private readonly batchName: string | undefined;
  private batchRoot: Promise<string> | undefined;
  constructor(private readonly directory: string, private readonly policy: DuplicatePolicy = 'auto-rename', private readonly batch?: { paths: readonly string[]; enabled: boolean; now?: Date; organization?: ReceiveOrganization; senderName?: string }) {
    this.batchName = batch && batch.organization !== 'type' ? looseBatchFolder(batch.paths.map(safeRelativePath), batch.enabled, batch.now) : undefined;
  }
  async path(value: string): Promise<string> {
    const path = safeRelativePath(value);
    if (this.batch?.organization === 'sender') {
      const folder = senderFolder(this.batch.senderName ?? '');
      this.senderLayout ??= realpath(this.directory).then((root) => safeSubdirectory(root, folder)).then((directory) => new DownloadLayout(directory, this.policy, { ...this.batch!, organization: 'off' }));
      return `${folder}/${await (await this.senderLayout).path(path)}`;
    }
    if (this.batch?.organization === 'type' && !path.includes('/')) {
      const category = fileCategory(path); await safeSubdirectory(await realpath(this.directory), category);
      return `${category}/${path}`;
    }
    if (this.batchName && !path.includes('/')) {
      this.batchRoot ??= this.reserve(this.batchName, true);
      return `${await this.batchRoot}/${path}`;
    }
    const parts = path.split('/'); const name = parts[0]!;
    if (parts.length === 1) return path;
    let reservation = this.roots.get(name);
    if (!reservation) { reservation = this.reserve(name); this.roots.set(name, reservation); }
    return [await reservation, ...parts.slice(1)].join('/');
  }
  private async reserve(name: string, fresh = false): Promise<string> {
    const root = await realpath(this.directory);
    if (!fresh && this.policy === 'skip-identical') {
      try { await safeSubdirectory(root, name); return name; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    for (let suffix = 0; suffix < 10000; suffix++) {
      const label = suffix ? ` (${suffix})` : '';
      const candidate = truncateName(name, 255 - Buffer.byteLength(label), 180 - label.length) + label;
      try { await mkdir(join(root, candidate)); return candidate; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    throw new Error('Too many folder collisions');
  }
}
export async function hashDiskFile(path: string, signal?: AbortSignal): Promise<string> {
  const digest = createHash('sha256');
  const stream = createReadStream(path, { highWaterMark: 256 * 1024, ...(signal ? { signal } : {}) });
  for await (const chunk of stream) digest.update(chunk as Buffer);
  return digest.digest('hex');
}
