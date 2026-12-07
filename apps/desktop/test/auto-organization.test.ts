import { mkdtemp, realpath, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { DownloadLayout, createDownloadPart, publishDownload } from '../../signaling/src/disk-storage';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function directory() { const root = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-sort-'))); roots.push(root); return root; }
it('keeps Off paths and existing loose batch grouping unchanged', async () => {
  const root = await directory();
  const layout = new DownloadLayout(root, 'auto-rename', { paths: ['file.pdf', 'Course/Week1/notes.pdf'], enabled: true, organization: 'off' });
  expect(await layout.path('file.pdf')).toBe('file.pdf');
  expect(await layout.path('Course/Week1/notes.pdf')).toBe('Course/Week1/notes.pdf');
  const batch = new DownloadLayout(root, 'auto-rename', { paths: ['a', 'b', 'c', 'd', 'e'], enabled: true, organization: 'off', now: new Date(2026, 11, 7, 14, 5) });
  expect(await batch.path('a')).toBe('LanShare-2026-12-07_14-05/a');
});
it.each([['../evil', 'evil'], ['CON', '_CON'], ['CLOCK$', '_CLOCK$'], ['CONIN$', '_CONIN$'], ['CONOUT$', '_CONOUT$'], ['CON .txt', '_CON .txt'], ['PC／Phone', 'PCPhone'], ['nul.txt', '_nul.txt'], ['... / \\ \u0000', 'Device'], ['Work\u0000PC', 'WorkPC'], ['Desk:top?', 'Desktop']])('sanitizes sender %j and preserves its folder tree', async (senderName, folder) => {
  const root = await directory();
  const layout = new DownloadLayout(root, 'auto-rename', { paths: ['Course/Week1/notes.pdf'], enabled: true, organization: 'sender', senderName });
  const path = await layout.path('Course/Week1/notes.pdf');
  expect(path).toBe(`${folder}/Course/Week1/notes.pdf`);
  const part = await createDownloadPart(root, path); await writeFile(part, 'notes');
  const saved = await publishDownload(part, root, path);
  expect(saved).toBe(join(root, folder, 'Course', 'Week1', 'notes.pdf'));
  expect(await readFile(saved, 'utf8')).toBe('notes');
});
it.each([['photo.PNG', 'Images'], ['clip.mp4', 'Videos'], ['notes.pdf', 'Documents'], ['data.zip', 'Archives'], ['song.mp3', 'Audio'], ['file.unknown', 'Other']])('sorts loose %s into %s even in large batches', async (file, category) => {
  const root = await directory(); await mkdir(join(root, category));
  const layout = new DownloadLayout(root, 'auto-rename', { paths: [file, 'a', 'b', 'c', 'd'], enabled: true, organization: 'type' });
  expect(await layout.path(file)).toBe(`${category}/${file}`);
});
it('shares the same sender folder reservation across concurrent nested files', async () => {
  const root = await directory();
  const paths = ['Course/Week1/a.pdf', 'Course/Week2/b.png', 'Course/Week3/c.txt'];
  const layout = new DownloadLayout(root, 'auto-rename', { paths, enabled: true, organization: 'sender', senderName: 'Phone' });
  expect(await Promise.all(paths.map((path) => layout.path(path)))).toEqual(['Phone/Course/Week1/a.pdf', 'Phone/Course/Week2/b.png', 'Phone/Course/Week3/c.txt']);
});
it('keeps nested trees intact in file-type mode and reserves colliding roots', async () => {
  const root = await directory(); await mkdir(join(root, 'Course'));
  const layout = new DownloadLayout(root, 'auto-rename', { paths: ['Course/Week1/notes.pdf', 'Course/image.png', 'loose.pdf'], enabled: true, organization: 'type' });
  expect(await Promise.all(['Course/Week1/notes.pdf', 'Course/image.png', 'loose.pdf'].map((path) => layout.path(path)))).toEqual(['Course (1)/Week1/notes.pdf', 'Course (1)/image.png', 'Documents/loose.pdf']);
});
