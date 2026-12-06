import { lstat, realpath } from 'node:fs/promises';
import { extname, isAbsolute, resolve } from 'node:path';
import { isInsideDirectory } from '../../signaling/src/disk-storage.js';

const viewable = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.ico', '.pdf', '.mp4', '.mkv', '.webm', '.mov', '.avi', '.mp3', '.wav', '.ogg', '.m4a', '.flac', '.txt', '.log', '.csv']);
export async function openSavedFile(directory: string, savedPath: string, shell: { openPath(path: string): Promise<string>; showItemInFolder(path: string): void }): Promise<void> {
  if (typeof savedPath !== 'string' || !savedPath || savedPath.length > 4096 || Array.from(savedPath).some((character) => character.charCodeAt(0) < 32) || !isAbsolute(savedPath) || savedPath.split(/[\\/]/u).includes('..')) throw new Error('Invalid saved file path');
  const root = await realpath(directory);
  const path = await realpath(savedPath);
  if (!isInsideDirectory(root, path) || !(await lstat(path)).isFile()) throw new Error('File is outside configured downloads folder');
  // Only passive formats can launch a viewer. Unknown formats and executables are revealed.
  if (!viewable.has(extname(path).toLowerCase()) || /:/u.test(path.slice(resolve(path).startsWith('\\\\') ? 0 : 2))) { shell.showItemInFolder(path); return; }
  const error = await shell.openPath(path);
  if (error) throw new Error(error);
}
