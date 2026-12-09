import { buildPeerClipboardMenu, sanitizeTrayPeers, dispatchPeerClipboard } from './tray-peers.js';
import type { DesktopPeer, DesktopClipboardPayload } from '../../client/src/desktop-bridge.js';
import { BytePacer, transferRate } from '../../signaling/src/stream-pacing.js';
import { words, type Language } from '../../client/src/preferences.js';
import { TransferQuitGuard, validateTaskbarProgress } from './transfer-ui.js';
import { runDesktopSelfCheck } from './self-check.js';
import { readClipboard } from './clipboard.js';
import { openSavedFile } from './open-saved-file.js';
import { watchWake } from './wake.js';
import { HttpPauseController } from '@lantern/transfer-core';
import { stableExecutablePath, WindowsSendTo } from './windows-integration.js';
import { safeHttpLink } from '@lantern/protocol';
import { LaunchFileQueue, parseFileArguments, SummonHotkey } from './launch.js';
import type * as DesktopServer from './server.js';
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, powerMonitor, powerSaveBlocker, shell, Tray, type IpcMainInvokeEvent } from 'electron';
import { mkdir, open, readFile, realpath, stat, statfs, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DownloadLayout, isInsideDirectory, identicalDownload, receiveOrganization, type ReceiveOrganization, type DuplicatePolicy } from '../../signaling/src/disk-storage.js';
import { uploadFromDisk } from './uploads.js';
import { DESKTOP_STREAM_BUFFER_BYTES, downloadToDisk, reusableLocalFile, validateStreamUrl, type DesktopDownload } from './downloads.js';
import { rankedLanIpv4 } from '../../signaling/src/lan-addresses.js';

const quitGuard = new TransferQuitGuard();
let progressTimer: ReturnType<typeof setTimeout> | undefined;
async function requestTrayQuit(): Promise<void> {
  await quitGuard.request(transferActive || operations.size > 0 || sources.size > 0, async () => {
    const result = await dialog.showMessageBox({ type: 'warning', title: 'LanShare',
      message: words[language].quitConfirmation,
      buttons: [words[language].keepTransferring, words[language].quitApp], defaultId: 0, cancelId: 0, noLink: true });
    return result.response === 1;
  }, () => app.quit());
}
const origin = 'http://127.0.0.1:8787';
const here = fileURLToPath(new URL('.', import.meta.url));
let window: BrowserWindow | undefined;
let tray: Tray | undefined;
let server: Awaited<ReturnType<typeof DesktopServer.startDesktopServer>> | undefined;
let quitting = false;
let powerId: number | undefined;
let transferActive = false;
let transferPaused = false;
let downloads = '';
let duplicatePolicy: DuplicatePolicy = 'auto-rename';
let groupLooseFiles = true;
let organization: ReceiveOrganization = 'off';
let onlinePeers: DesktopPeer[] = [];
let transferSpeedLimit = 0;
let downloadPacer: BytePacer | undefined;
let stopWake: (() => void) | undefined;
let pendingClipboard: DesktopClipboardPayload | undefined;
const operations = new Map<string, AbortController>();
const pauses = new Map<string, HttpPauseController>();
const sources = new Set<string>();
const launchFiles = new LaunchFileQueue();
const diskSources = new Map<string, string>();
let rendererReady = false;
let hotkeyEnabled = false;
let language: Language = 'en';
let sendTo: WindowsSendTo | undefined;
const stableExe = () => stableExecutablePath(process.env, () => app.getPath('exe'));
const downloadLayouts = new Map<string, DownloadLayout>();
const summon = new SummonHotkey(globalShortcut, focus);
async function enqueueLaunchFiles(argv: string[], cwd: string): Promise<void> {
  launchFiles.add(await parseFileArguments(argv, cwd, app.isPackaged));
  focus();
  if (rendererReady) window?.webContents.send('desktop:launch-files-available');
}
async function saveSettings(): Promise<void> {
  await mkdir(app.getPath('userData'), { recursive: true });
  await writeFile(join(app.getPath('userData'), 'settings.json'), JSON.stringify({ downloads, hotkeyEnabled, duplicatePolicy, groupLooseFiles, receiveOrganization: organization, transferSpeedLimit, language }), { mode: 0o600 });
}
async function currentSettings() { return { receiveOrganization: organization, downloadsFolder: downloads, duplicatePolicy, groupLooseFiles, transferSpeedLimit, ...summon.status, sendToAvailable: process.platform === 'win32', sendToEnabled: await sendTo?.enabled() ?? false }; }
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
  try { const value: unknown = JSON.parse(await readFile(join(app.getPath('userData'), 'settings.json'), 'utf8')); const stored = record(value)['downloads']; organization = receiveOrganization(record(value)['receiveOrganization']); transferSpeedLimit = transferRate(record(value)['transferSpeedLimit']); downloadPacer = transferSpeedLimit ? new BytePacer(transferSpeedLimit) : undefined; groupLooseFiles = record(value)['groupLooseFiles'] != false; language = record(value)['language'] === 'ar' ? 'ar' : 'en'; hotkeyEnabled = record(value)['hotkeyEnabled'] === true; duplicatePolicy = record(value)['duplicatePolicy'] === 'skip-identical' ? 'skip-identical' : 'auto-rename'; if (typeof stored === 'string' && stored.length < 4096) downloads = resolve(stored); } catch { /* First launch uses the default downloads folder. */ }
  await mkdir(downloads, { recursive: true }); downloads = await realpath(downloads);
}
function installBridge(getDiagnostics: typeof DesktopServer.getDesktopDiagnostics, firewallCommand: string): void {
  handle('desktop:language', async (value) => {
    if (value !== 'en' && value !== 'ar') throw new Error('Invalid language');
    if (language === value) return;
    language = value; menu(); await saveSettings();
  });
  handle('desktop:self-check', () => runDesktopSelfCheck(downloads));
  handle('desktop:taskbar-progress', (input) => {
    const progress = validateTaskbarProgress(input);
    clearTimeout(progressTimer);
    window?.setProgressBar(progress.value, { mode: progress.mode });
    if (progress.mode === 'error') progressTimer = setTimeout(() => window?.setProgressBar(-1), 5000);
  });
  handle('desktop:diagnostics', () => getDiagnostics());
  handle('desktop:copy-firewall', () => clipboard.writeText(firewallCommand));
  handle('desktop:clean-temp', () => { if (!server) throw new Error('Desktop server unavailable'); return server.cleanTempFiles(); });
  handle('desktop:settings', currentSettings);
  handle('desktop:online-peers', (value) => { onlinePeers = sanitizeTrayPeers(value); menu(); });
  handle('desktop:receive-organization', async (value) => {
    if (typeof value !== 'string' || !['off', 'sender', 'type'].includes(value) || operations.size || transferActive) throw new Error('Wait for active transfers');
    const previous = organization; organization = receiveOrganization(value);
    try { await saveSettings(); } catch (error) { organization = previous; throw error; }
    downloadLayouts.clear(); return currentSettings();
  });
  handle('desktop:duplicate-policy', async (value) => {
    if (value !== 'auto-rename' && value !== 'skip-identical') throw new Error('Invalid duplicate policy');
    if (operations.size || transferActive) throw new Error('Wait for active transfers before changing duplicate policy');
    const previous = duplicatePolicy; duplicatePolicy = value;
    try { await saveSettings(); } catch (error) { duplicatePolicy = previous; throw error; }
    return currentSettings();
  });
  handle('desktop:transfer-speed-limit', async (value) => {
    if (typeof value !== 'number' || ![0, 10_000_000, 25_000_000].includes(value) || operations.size || transferActive) throw new Error('Invalid transfer speed limit');
    const previous = transferSpeedLimit; transferSpeedLimit = value;
    try { await saveSettings(); } catch (error) { transferSpeedLimit = previous; throw error; }
    downloadPacer = value ? new BytePacer(value) : undefined; return currentSettings();
  });
  handle('desktop:group-loose-files', async (enabled) => {
    if (typeof enabled !== 'boolean' || operations.size || transferActive) throw new Error('Wait for active transfers');
    const previous = groupLooseFiles; groupLooseFiles = enabled;
    try { await saveSettings(); } catch (error) { groupLooseFiles = previous; throw error; }
    return currentSettings();
  });
  handle('desktop:read-clipboard', () => readClipboard(clipboard));
  handle('desktop:open-folder', async (input) => {
    const path = await realpath(string(input));
    if (path !== downloads && !isInsideDirectory(downloads, path) || !(await stat(path)).isDirectory()) throw new Error('Invalid downloads folder');
    const error = await shell.openPath(path); if (error) throw new Error(error);
  });
  handle('desktop:open-saved-file', (input) => openSavedFile(downloads, string(input), shell));
  handle('desktop:take-clipboard', () => { const value = pendingClipboard; pendingClipboard = undefined; return value; });
  handle('desktop:send-to', async (enabled) => {
    if (typeof enabled !== 'boolean' || !sendTo) throw new Error('Invalid SendTo setting');
    await sendTo.setEnabled(enabled); return currentSettings();
  });
  handle('desktop:open-link', async (input) => { const url = safeHttpLink(string(input)); if (!url) throw new Error('Only HTTP(S) links are allowed'); await shell.openExternal(url); });
  handle('desktop:copy-text', (input) => clipboard.writeText(string(input, 65536)));
  handle('desktop:free-space', async () => { const info = await statfs(downloads, { bigint: true }); return { bytes: (info.bavail * info.bsize).toString() }; });
  handle('desktop:hotkey', async (enabled) => {
    if (typeof enabled !== 'boolean') throw new Error('Invalid hotkey setting');
    const previous = hotkeyEnabled; hotkeyEnabled = enabled;
    try { await saveSettings(); } catch (error) { hotkeyEnabled = previous; throw error; }
    summon.setEnabled(enabled); return currentSettings();
  });
  handle('desktop:take-launch-files', async () => {
    rendererReady = true; const paths: string[] = []; launchFiles.flush((batch) => paths.push(...batch));
    const files = [];
    for (const path of paths) {
      if (diskSources.size >= 256) break;
      try {
        const info = await stat(path); if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size > 2 ** 40) continue;
        const id = randomUUID(); diskSources.set(id, path);
        files.push({ id, name: basename(path), size: String(info.size), mime: 'application/octet-stream' });
      } catch { /* A launch source may disappear before the renderer is ready. */ }
    }
    return files;
  });
  handle('desktop:read-source', async (input) => {
    const args = record(input); const path = diskSources.get(string(args['id'], 100));
    const offset = Number(string(args['offset'], 20)); const length = args['length'];
    if (!path || !Number.isSafeInteger(offset) || offset < 0 || typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1 || length > 512 * 1024) throw new Error('Invalid source read');
    const file = await open(path, 'r');
    try { const bytes = Buffer.alloc(length); const result = await file.read(bytes, 0, length, offset); return { data: bytes.subarray(0, result.bytesRead).toString('base64') }; }
    finally { await file.close(); }
  });
  handle('desktop:release-source', (id) => { diskSources.delete(string(id, 100)); });
  handle('desktop:pick-folder', async () => {
    if (operations.size || sources.size) throw new Error('Wait for active transfers before changing folders');
    const result = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], defaultPath: downloads });
    if (!result.canceled && result.filePaths[0]) {
      const next = await realpath(result.filePaths[0]);
      const previous = downloads; downloads = next;
      try { await saveSettings(); } catch (error) { downloads = previous; throw error; }
    }
    return currentSettings();
  });
  handle('desktop:reveal', async (input) => {
    const path = await realpath(string(input));
    if (!isInsideDirectory(downloads, path)) throw new Error('File is outside configured downloads folder');
    shell.showItemInFolder(path);
  });
  handle('desktop:active', (active) => {
    if (typeof active !== 'boolean') throw new Error('Invalid transfer activity');
    transferActive = active;
    if (active && !transferPaused && powerId === undefined) powerId = powerSaveBlocker.start('prevent-app-suspension');
    if (!active) { releasePower(); for (const id of sources) server?.streams.cancel(id); sources.clear(); downloadLayouts.clear(); }
  });
  handle('desktop:notify', (input) => {
    const body = string(input, 300);
    if (window && (!window.isVisible() || !window.isFocused()) && Notification.isSupported()) { const notification = new Notification({ title: 'LanShare', body }); notification.on('click', focus); notification.show(); }
  });
  handle('desktop:paused', (paused) => {
    if (typeof paused !== 'boolean') throw new Error('Invalid pause state');
    transferPaused = paused;
    for (const id of sources) server?.streams.setPaused(id, paused);
    if (paused) releasePower();
    else if (transferActive && powerId === undefined) powerId = powerSaveBlocker.start('prevent-app-suspension');
  });
  handle('desktop:http-paused', (input) => {
    const args = record(input); if (typeof args['paused'] !== 'boolean') throw new Error('Invalid pause state');
    pauses.get(string(args['operationId'], 200))?.setPaused(args['paused']);
  });
  handle('desktop:cancel', (input) => operations.get(string(input, 200))?.abort());
  handle('desktop:register', async (input) => {
    const args = record(input);
    const path = args['sourceId'] === undefined ? string(args['diskPath']) : diskSources.get(string(args['sourceId'], 100));
    if (!path) throw new Error('Source expired');
    const sessionId = string(args['sessionId'], 100); const peerId = string(args['peerId'], 100); const receiverId = string(args['receiverId'], 100);
    const fileIndex = args['fileIndex'];
    if (!Number.isSafeInteger(fileIndex) || (fileIndex as number) < 0 || !server || sources.size >= 64) throw new Error('Invalid disk registration');
    const sourceSession = randomUUID(); sources.add(sourceSession);
    const prepared = await server.streams.prepare(peerId, receiverId, sourceSession, sessionId, [{ fileIndex: fileIndex as number, path: string(args['path']), size: string(args['size'], 20), mime: 'application/octet-stream' }], true);
    server.streams.respond(sourceSession, receiverId, sessionId, undefined);
    try {
      const sha256 = await server.streams.registerDisk(prepared.token, sourceSession, peerId, fileIndex as number, path);
      const base = prepared.urls.find((url) => !url.includes('127.0.0.1') && !url.includes('localhost'));
      if (!base) throw new Error('No physical LAN IPv4 address found');
      const url = new URL(base); url.searchParams.set('sessionId', sourceSession); url.searchParams.set('peer', receiverId); url.searchParams.set('fileIndex', String(fileIndex));
      return { sha256, sourceUrl: url.href };
    } catch (error) { server.streams.cancel(sourceSession); sources.delete(sourceSession); throw error; }
  });
  handle('desktop:upload', async (input) => {
    const args = record(input);
    const path = args['sourceId'] === undefined ? string(args['diskPath']) : diskSources.get(string(args['sourceId'], 100));
    if (!path) throw new Error('Source expired');
    const operationId = string(args['operationId'], 200);
    const fileIndex = args['fileIndex'];
    if (!Number.isSafeInteger(fileIndex) || (fileIndex as number) < 0 || operations.size >= 4 || operations.has(operationId)) throw new Error('Upload operation unavailable');
    const request = { url: string(args['url']), sessionId: string(args['sessionId'], 100), peerId: string(args['peerId'], 100), fileIndex: fileIndex as number, size: string(args['size'], 20) };
    validateStreamUrl(request.url);
    const controller = new AbortController(); operations.set(operationId, controller);
    const pause = new HttpPauseController(); pauses.set(operationId, pause);
    try {
      return await uploadFromDisk(request, path, controller.signal, (bytes) => window?.webContents.send('desktop:progress', { operationId, bytes }), pause, (reconnecting) => window?.webContents.send('desktop:progress', { operationId, reconnecting }), { bytesPerSecond: transferSpeedLimit, ...(downloadPacer ? { pacer: downloadPacer } : {}) });
    } finally { operations.delete(operationId); pauses.delete(operationId); }
  });
  handle('desktop:download', async (input) => {
    const args = record(input);
    const request: DesktopDownload = { operationId: string(args['operationId'], 200), url: string(args['url']), path: string(args['path']), size: string(args['size'], 20), sha256: string(args['sha256'], 64) };
    if (operations.size >= 4 || operations.has(request.operationId)) throw new Error('Download operation unavailable');
    const url = validateStreamUrl(request.url);
    const address = server?.http.address();
    const activePort = address && typeof address !== 'string' ? address.port : 0;
    const local = reusableLocalFile(url, activePort, rankedLanIpv4(), request.sha256, (token, fileIndex, hash) => server?.streams.savedFile(token, fileIndex, hash));
    if (local && isInsideDirectory(downloads, local)) return { execution: { path: 'desktop-local-reuse', streams: 0 }, savedPath: local, folderPath: dirname(local), skipped: server?.streams.wasSkipped(url.pathname.split('/').at(-1) ?? '', Number(url.searchParams.get('fileIndex'))) };
    const batchPaths = args['batchPaths'];
    if (batchPaths !== undefined && (!Array.isArray(batchPaths) || batchPaths.length > 4096 || batchPaths.some((path) => typeof path !== 'string'))) throw new Error('Invalid batch paths');
    if (organization === 'off' && duplicatePolicy === 'skip-identical' && !(groupLooseFiles && Array.isArray(batchPaths) && batchPaths.length >= 5 && batchPaths.every((path: string) => !path.includes('/') && !path.includes('\\')))) {
      const existing = await identicalDownload(downloads, request.path, request.size, request.sha256);
      if (existing) return { execution: { path: 'desktop-local-reuse', streams: 0 }, savedPath: existing, folderPath: dirname(existing), skipped: true };
    }
    const key = request.operationId.split(':')[0]!;
    if (!downloadLayouts.has(key)) { if (downloadLayouts.size >= 64) throw new Error('Too many download sessions'); downloadLayouts.set(key, new DownloadLayout(downloads, duplicatePolicy, { paths: batchPaths as string[] ?? [request.path], enabled: groupLooseFiles, organization, senderName: typeof args['senderName'] === 'string' ? args['senderName'].slice(0, 160) : '' })); }
    const controller = new AbortController(); operations.set(request.operationId, controller);
    const pause = new HttpPauseController(); pauses.set(request.operationId, pause);
    try {
      const savedPath = await downloadToDisk(request, downloads, controller.signal, (bytes) => window?.webContents.send('desktop:progress', { operationId: request.operationId, bytes }), downloadLayouts.get(key), pause, duplicatePolicy, (reconnecting) => window?.webContents.send('desktop:progress', { operationId: request.operationId, reconnecting }), { bytesPerSecond: transferSpeedLimit, ...(downloadPacer ? { pacer: downloadPacer } : {}) });
      return { savedPath, folderPath: dirname(savedPath), execution: { path: 'desktop-http-download', streams: 1, bufferBytes: DESKTOP_STREAM_BUFFER_BYTES, bytesPerSecond: transferSpeedLimit } };
    } finally { operations.delete(request.operationId); pauses.delete(request.operationId); }
  });
}
function menu(): void {
  tray?.setContextMenu(Menu.buildFromTemplate([
    { label: words[language].openApp, click: focus },
    { label: words[language].sendClipboard, click: () => {
      focus();
      void readClipboard(clipboard).then((payload) => { pendingClipboard = payload; window?.webContents.send('desktop:clipboard-available'); }).catch(() => { dialog.showErrorBox(words[language].sendClipboard, words[language].clipboardUnavailable); });
    } },
    { label: words[language].sendClipboardTo, submenu: buildPeerClipboardMenu(onlinePeers, language, (deviceId) => {
      void dispatchPeerClipboard(deviceId, () => onlinePeers, () => readClipboard(clipboard), focus, (payload) => { pendingClipboard = payload; window?.webContents.send('desktop:clipboard-available'); }).catch(() => { dialog.showErrorBox(words[language].sendClipboard, words[language].clipboardPeerUnavailable); });
    }) },
    { label: words[language].openDownloads, click: () => { void shell.openPath(downloads); } },
    { label: words[language].startWithWindows, type: 'checkbox', checked: app.getLoginItemSettings({ path: stableExe() }).openAtLogin, click: (item) => { app.setLoginItemSettings({ openAtLogin: item.checked, path: stableExe() }); menu(); } },
    { type: 'separator' }, { label: words[language].quitApp, click: () => { void requestTrayQuit().catch(() => undefined); } },
  ]));
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', (_event, argv, cwd) => { void enqueueLaunchFiles(argv, cwd).catch(() => focus()); });
  app.on('window-all-closed', () => {});
  app.on('before-quit', (event) => {
    if (quitting) return; event.preventDefault(); quitting = true; clearTimeout(progressTimer); stopWake?.(); summon.dispose(); releasePower();
    for (const operation of operations.values()) operation.abort();
    void (server?.close() ?? Promise.resolve()).finally(() => { tray?.destroy(); app.quit(); });
  });
  void app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    app.setAppUserModelId('com.lantern.desktop');
    await settings();
    sendTo = new WindowsSendTo(app.getPath('appData'), stableExe, shell);
    if (process.platform === 'win32' && app.getLoginItemSettings().openAtLogin) app.setLoginItemSettings({ openAtLogin: true, path: stableExe() });
    summon.setEnabled(hotkeyEnabled);
    await enqueueLaunchFiles(process.argv, process.cwd());
    process.env['LANSHARE_CLIENT_DIR'] = app.isPackaged ? join(process.resourcesPath, 'client') : resolve(here, '../../client/dist');
    const modulePath = './server.mjs';
    const bundled = await import(modulePath) as typeof DesktopServer;
    server = await bundled.startWithRecovery(() => bundled.startDesktopServer({ downloadsDirectory: () => downloads, duplicatePolicy: () => duplicatePolicy, groupLooseFiles: () => groupLooseFiles, receiveOrganization: () => organization, bytesPerSecond: () => transferSpeedLimit }), async (port) => {
      const t = words[language];
      const result = await dialog.showMessageBox({ type: 'warning', title: 'LanShare — ' + t.portConflict, message: t.portInUse.replace('{port}', String(port)), detail: t.portConflictHint.replace('{port}', String(port)), buttons: [t.retry, t.exitApp], defaultId: 0, cancelId: 1, noLink: true });
      return result.response === 0 ? 'retry' : 'exit';
    });
    if (!server) { app.quit(); return; }
    stopWake = watchWake(powerMonitor, () => server?.refreshNetwork(), () => window?.webContents.send('desktop:network-refreshed'));
    installBridge(bundled.getDesktopDiagnostics, bundled.FIREWALL_FIX_COMMAND);
    window = new BrowserWindow({ width: 1120, height: 800, minWidth: 720, minHeight: 560, title: 'LanShare', autoHideMenuBar: true, webPreferences: { preload: join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event, url) => { if (new URL(url).origin !== origin) event.preventDefault(); });
    window.on('close', (event) => { if (!quitting) { event.preventDefault(); window?.hide(); } });
    window.webContents.on('did-start-loading', () => { rendererReady = false; onlinePeers = []; menu(); });
    window.webContents.on('render-process-gone', () => { rendererReady = false; onlinePeers = []; menu(); diskSources.clear(); releasePower(); for (const operation of operations.values()) operation.abort(); });
    const icon = nativeImage.createFromPath(join(here, '../assets/tray.png'));
    tray = new Tray(icon); tray.setToolTip('LanShare'); tray.on('double-click', focus); menu();
    await window.loadURL(origin);
  }).catch(() => { dialog.showErrorBox(words[language].startupFailed, words[language].startupHint); app.quit(); });
}
