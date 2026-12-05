import type * as DesktopServer from './server.js';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Notification, powerSaveBlocker, shell, Tray, type IpcMainInvokeEvent } from 'electron';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { isInsideDirectory } from '../../signaling/src/disk-storage.js';
import { downloadToDisk, validateStreamUrl, type DesktopDownload } from './downloads.js';

const origin = 'http://127.0.0.1:8787';
const here = fileURLToPath(new URL('.', import.meta.url));
let window: BrowserWindow | undefined;
let tray: Tray | undefined;
let server: Awaited<ReturnType<typeof DesktopServer.startDesktopServer>> | undefined;
let quitting = false;
let powerId: number | undefined;
let downloads = '';
const operations = new Map<string, AbortController>();
const sources = new Set<string>();
function focus(): void { if (!window) return; if (window.isMinimized()) window.restore(); window.show(); window.focus(); }
function releasePower(): void { if (powerId !== undefined && powerSaveBlocker.isStarted(powerId)) powerSaveBlocker.stop(powerId); powerId = undefined; }
function trusted(event: IpcMainInvokeEvent): void {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || new URL(event.senderFrame.url).origin !== origin) throw new Error('Untrusted desktop request');
}
function handle(channel: string, callback: (input: unknown) => unknown): void {
  ipcMain.handle(channel, (event, input: unknown) => { trusted(event); return callback(input); });
}
function string(value: unknown, limit = 4096): string { if (typeof value !== 'string' || !value || value.length > limit) throw new Error('Invalid desktop argument'); return value; }
function record(input: unknown): Record<string, unknown> { if (!input || typeof input !== 'object') throw new Error('Invalid desktop arguments'); return input as Record<string, unknown>; }
async function settings(): Promise<void> {
  downloads = join(app.getPath('downloads'), 'LanShare');
  try { const value: unknown = JSON.parse(await readFile(join(app.getPath('userData'), 'settings.json'), 'utf8')); const stored = record(value)['downloads']; if (typeof stored === 'string' && stored.length < 4096) downloads = resolve(stored); } catch { /* First launch uses the default downloads folder. */ }
  await mkdir(downloads, { recursive: true }); downloads = await realpath(downloads);
}
function installBridge(getDiagnostics: typeof DesktopServer.getDesktopDiagnostics, firewallCommand: string): void {
  handle('desktop:diagnostics', () => getDiagnostics());
  handle('desktop:copy-firewall', () => { clipboard.writeText(firewallCommand); });
  handle('desktop:clean-temp', () => { if (!server) throw new Error('Desktop server unavailable'); return server.cleanTempFiles(); });
  handle('desktop:settings', () => ({ downloadsFolder: downloads }));
  handle('desktop:pick-folder', async () => {
    if (operations.size || sources.size) throw new Error('Wait for active transfers before changing folders');
    const result = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], defaultPath: downloads });
    if (!result.canceled && result.filePaths[0]) {
      const next = await realpath(result.filePaths[0]);
      await mkdir(app.getPath('userData'), { recursive: true });
      await writeFile(join(app.getPath('userData'), 'settings.json'), JSON.stringify({ downloads: next }), { mode: 0o600 }); downloads = next;
    }
    return { downloadsFolder: downloads };
  });
  handle('desktop:reveal', async (input) => {
    const path = await realpath(string(input));
    if (!isInsideDirectory(downloads, path)) throw new Error('File is outside configured downloads folder');
    shell.showItemInFolder(path);
  });
  handle('desktop:active', (active) => {
    if (typeof active !== 'boolean') throw new Error('Invalid transfer activity');
    if (active && powerId === undefined) powerId = powerSaveBlocker.start('prevent-app-suspension');
    if (!active) { releasePower(); for (const id of sources) server?.streams.cancel(id); sources.clear(); }
  });
  handle('desktop:notify', (input) => {
    const body = string(input, 300);
    if (window && (!window.isVisible() || !window.isFocused()) && Notification.isSupported()) { const notification = new Notification({ title: 'LanShare', body }); notification.on('click', focus); notification.show(); }
  });
  handle('desktop:cancel', (input) => operations.get(string(input, 200))?.abort());
  handle('desktop:register', async (input) => {
    const args = record(input);
    const path = string(args['diskPath']);
    const sessionId = string(args['sessionId'], 100); const peerId = string(args['peerId'], 100); const receiverId = string(args['receiverId'], 100);
    const fileIndex = args['fileIndex'];
    if (!Number.isSafeInteger(fileIndex) || (fileIndex as number) < 0 || !server || sources.size >= 64) throw new Error('Invalid disk registration');
    const sourceSession = randomUUID(); sources.add(sourceSession);
    const prepared = await server.streams.prepare(peerId, receiverId, sourceSession, sessionId, [{ fileIndex: fileIndex as number, path: string(args['path']), size: string(args['size'], 20), mime: 'application/octet-stream' }]);
    server.streams.respond(sourceSession, receiverId, sessionId, undefined);
    try {
      const sha256 = await server.streams.registerDisk(prepared.token, sourceSession, peerId, fileIndex as number, path);
      const base = prepared.urls.find((url) => !url.includes('127.0.0.1') && !url.includes('localhost'));
      if (!base) throw new Error('No physical LAN IPv4 address found');
      const url = new URL(base); url.searchParams.set('sessionId', sourceSession); url.searchParams.set('peer', receiverId); url.searchParams.set('fileIndex', String(fileIndex));
      return { sha256, sourceUrl: url.href };
    } catch (error) { server.streams.cancel(sourceSession); sources.delete(sourceSession); throw error; }
  });
  handle('desktop:download', async (input) => {
    const args = record(input);
    const request: DesktopDownload = { operationId: string(args['operationId'], 200), url: string(args['url']), path: string(args['path']), size: string(args['size'], 20), sha256: string(args['sha256'], 64) };
    if (operations.size >= 4 || operations.has(request.operationId)) throw new Error('Download operation unavailable');
    const url = validateStreamUrl(request.url);
    const local = url.hostname === '127.0.0.1' && url.port === '8787' ? server?.streams.savedFile(url.pathname.split('/').at(-1) ?? '', Number(url.searchParams.get('fileIndex')), request.sha256) : undefined;
    if (local && isInsideDirectory(downloads, local)) return { savedPath: local };
    const controller = new AbortController(); operations.set(request.operationId, controller);
    try {
      const savedPath = await downloadToDisk(request, downloads, controller.signal, (bytes) => window?.webContents.send('desktop:progress', { operationId: request.operationId, bytes }));
      return { savedPath };
    } finally { operations.delete(request.operationId); }
  });
}
function menu(): void {
  tray?.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open LanShare', click: focus },
    { label: 'Open Downloads Folder', click: () => { void shell.openPath(downloads); } },
    { label: 'Start with Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: (item) => { app.setLoginItemSettings({ openAtLogin: item.checked, path: process.env['PORTABLE_EXECUTABLE_FILE'] ?? process.execPath }); menu(); } },
    { type: 'separator' }, { label: 'Quit', click: () => app.quit() },
  ]));
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', focus);
  app.on('window-all-closed', () => {});
  app.on('before-quit', (event) => {
    if (quitting) return; event.preventDefault(); quitting = true; releasePower();
    for (const operation of operations.values()) operation.abort();
    void (server?.close() ?? Promise.resolve()).finally(() => { tray?.destroy(); app.quit(); });
  });
  void app.whenReady().then(async () => {
    app.setAppUserModelId('com.lantern.desktop');
    await settings();
    process.env['LANSHARE_CLIENT_DIR'] = app.isPackaged ? join(process.resourcesPath, 'client') : resolve(here, '../../client/dist');
    const modulePath = './server.mjs';
    const bundled = await import(modulePath) as typeof DesktopServer;
    server = await bundled.startWithRecovery(() => bundled.startDesktopServer({ downloadsDirectory: () => downloads }), async (port) => {
      const result = await dialog.showMessageBox({ type: 'warning', title: 'LanShare — Port conflict / تعارض المنفذ', message: `Port ${port} is already in use / المنفذ ${port} مستخدم بالفعل`, detail: `Close the older LanShare or Node process using port ${port}, then choose Retry. Use Task Manager to identify your old process; do not stop unfamiliar services.
أغلق نسخة LanShare أو عملية Node القديمة التي تستخدم المنفذ ${port} ثم اضغط إعادة المحاولة.`, buttons: ['Retry / إعادة المحاولة', 'Exit / خروج'], defaultId: 0, cancelId: 1, noLink: true });
      return result.response === 0 ? 'retry' : 'exit';
    });
    if (!server) { app.quit(); return; }
    installBridge(bundled.getDesktopDiagnostics, bundled.FIREWALL_FIX_COMMAND);
    window = new BrowserWindow({ width: 1120, height: 800, minWidth: 720, minHeight: 560, title: 'LanShare', webPreferences: { preload: join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event, url) => { if (new URL(url).origin !== origin) event.preventDefault(); });
    window.on('close', (event) => { if (!quitting) { event.preventDefault(); window?.hide(); } });
    window.webContents.on('render-process-gone', () => { releasePower(); for (const operation of operations.values()) operation.abort(); });
    const icon = nativeImage.createFromPath(join(here, '../assets/tray.png'));
    tray = new Tray(icon); tray.setToolTip('LanShare'); tray.on('double-click', focus); menu();
    await window.loadURL(origin);
  }).catch((error: unknown) => { dialog.showErrorBox('LanShare could not start', `Port 8787 must be available. ${error instanceof Error ? error.message : String(error)}`); app.quit(); });
}
