import { desktopShortcut } from './desktop-shortcuts';
import type { ReceiveOrganization } from './desktop-bridge';
import { readHomeClipboard, preferredClipboardPeer } from './home-clipboard';
import { AndroidBackgroundSettings, FriendlyNameSettings, QuickSelfCheck } from './native-polish';
import { copyText, safeHttpLink, openReceivedLink } from './text-ux';
export { safeHttpLink } from './text-ux';
import { desktopBridge } from './desktop-bridge';
import { preflightNativeStorage } from './storage-preflight';
import { InsufficientStorageError } from './transfer-presentation';
import { watchDesktopLaunchFiles } from './desktop-sources';
import { DesktopLifecycle, DesktopSavedFile, DesktopSettings, DesktopDiagnostics, AutoAcceptedNotice, ClipboardNotice } from './desktop-ui';
import { TrustedDeviceSettings } from './trusted-device-settings';
import { APP_VERSION, UpdateSettings } from './updates';
import { useGuestReceive, guestReceiveBase } from './guest-receive';
import { createGuestDrop, type DropSession } from './guest-drop';
import { createContext, useContext, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { BackNavigationStack } from './back-navigation';
import { useAnimatedPresence } from './use-animated-presence';
import { AnimatePresence, motion, MotionConfig } from 'framer-motion';
import { ArrowUpRight, Check, File as FileIcon, Folder, Globe, Laptop, LoaderCircle, Monitor, Moon, Pencil, Radio, Settings2, ShieldCheck, Smartphone, Sun, Tablet, Wifi, X } from 'lucide-react';
import type { Device } from '@lantern/client-sdk';
import { isTextManifest, MAX_TEXT_BYTES, type SourceTree } from '@lantern/transfer-core';
import type { ClientModel, ClientSnapshot, IncomingView, PlatformAdapter, TransferHistoryEntry, TransferView } from './runtime';
import type { ReceivedFile } from './storage';
import { formatBytes, formatEta, formatSpeed, readPreference, savePreference, words, type Language } from './preferences';
import { canForwardHistory, filterHistory, formatLanSavings, forwardHistory, type HistoryFilter } from './history';
import { StagingPreview, DiagnosticsCard, PeerTargets } from './composer-polish';
import { appendStaged, removeStaged } from './staging';
import { completionFeedback, playChime, soundEffectsEnabled, saveSoundEffects } from './sounds';
import { selectFiles } from './sources';
import { watchDesktopInput, keepScreenAwake } from './desktop-input';
import { currentPlatform } from './platform';
import { LanternNativeUi } from './android-native-plugins';
import { nativeAndroid as isNativeAndroid } from './server-url';
import { LanternStorage } from './android-plugins';
import { pickNativeSources } from './android-storage';
import { watchForSharedFiles, type AndroidClientBridge } from './android-shares';

type Text = typeof words[Language];
export function DeviceIcon({ type, size = 26 }: { type: Device['type']; size?: number }) {
  const Icon = type === 'phone' ? Smartphone : type === 'tablet' ? Tablet : type === 'laptop' ? Laptop : Monitor;
  return <Icon size={size} strokeWidth={1.5} aria-hidden='true' />;
}
const SheetStack = createContext<BackNavigationStack | null>(null);
function AnimatedPresence({ open, children }: { open: boolean; children: ReactNode }) {
  const { present, phase } = useAnimatedPresence(open);
  const [lastChildren, setLastChildren] = useState(children);
  useEffect(() => { if (open) setLastChildren(children); }, [children, open]);
  return present ? <div className={`motion-presence motion-presence-${phase}`}>{lastChildren}</div> : null;
}
function Sheet({ title, children, onClose, staging = false }: { title: string; children: ReactNode; onClose: () => void; staging?: boolean }) {
  const stack = useContext(SheetStack);
  const ref = useRef<HTMLDialogElement>(null);
  const suppressClose = useRef(false);
  const closeTimer = useRef<number | undefined>(undefined);
  const [closing, setClosing] = useState(false);
  const dismiss = () => {
    if (closeTimer.current !== undefined) return;
    const instant = navigator.userAgent.includes('jsdom') || !('onanimationend' in window) || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (instant) { ref.current?.close(); return; }
    setClosing(true);
    closeTimer.current = window.setTimeout(() => ref.current?.close(), 220);
  };
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const dialogs = document.querySelectorAll('dialog[open]');
      if ((stack?.dropTarget ?? dialogs[dialogs.length - 1]) !== ref.current) return;
      event.preventDefault(); event.stopImmediatePropagation(); dismiss();
    };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
  }, []);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    suppressClose.current = false; closeTimer.current = undefined; setClosing(false);
    if (!dialog.open) dialog.showModal();
    const unregister = stack?.register(dialog, staging);
    return () => { window.clearTimeout(closeTimer.current); closeTimer.current = undefined; unregister?.(); if (dialog.open) { suppressClose.current = true; dialog.close(); } };
  }, [stack, staging]);
  return <dialog ref={ref} data-closing={closing || undefined} aria-labelledby={id} onClick={(event) => {
    if (event.target !== event.currentTarget) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (event.clientX >= rect.left && event.clientX < rect.right && event.clientY >= rect.top && event.clientY < rect.bottom) return;
    const dialogs = document.querySelectorAll('dialog[open]');
    if ((stack?.dropTarget ?? dialogs[dialogs.length - 1]) === ref.current) dismiss();
  }} onCancel={(event) => { event.preventDefault(); dismiss(); }} onClose={(event) => { if (event.currentTarget.open) return; window.clearTimeout(closeTimer.current); closeTimer.current = undefined; setClosing(false); if (!suppressClose.current) onClose(); }}>
    <div className='sheet-content'>
      <header className='sheet-header'><div className='sheet-grip' /><div className='flex items-center gap-4'><h1 id={id} className='sheet-title'>{title}</h1><button className='icon-button ms-auto' onClick={dismiss} aria-label={words[document.documentElement.lang === 'ar' ? 'ar' : 'en'].close}><X size={24} /></button></div></header>
      <div className='sheet-body'>{children}</div>
    </div>
  </dialog>;
}
function DeviceCard({ device, onClick, t, disabled = false }: { device: Device; onClick?: () => void; t: Text; disabled?: boolean }) {
  const content = <><span className='device-symbol'><DeviceIcon type={device.type} /></span><span className='device-copy'><strong dir='auto'>{device.name}</strong><span className='device-meta'><span className='os-badge'>{device.os}</span><span className='live-dot' />{t.online}</span></span>{onClick && <ArrowUpRight size={18} className='device-arrow' aria-hidden='true' />}</>;
  return onClick ? <button className='device-card' onClick={onClick} disabled={disabled}>{content}</button> : <div className='device-card'>{content}</div>;
}
function ReceivedDownload({ item, single, t }: { item: ReceivedFile; single: boolean; t: Text }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const objectUrl = URL.createObjectURL(item.file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [item.file]);
  return <li className={single ? 'received-file received-single' : 'received-file'}>
    {single && item.mime.startsWith('image/') && url && <img className='received-thumbnail' src={url} alt={item.name} loading='lazy' decoding='async' />}
    <span className='received-file-name'><bdi dir='ltr' className='bidi-isolate'>{item.path}</bdi><small dir='ltr' className='bidi-isolate'>{formatBytes(item.size)}</small></span>
    {url && <a className={single ? 'primary-button' : 'quiet-button compact-download'} href={url} download={item.name} type={item.mime} aria-label={`${t.downloadFile} ${item.name}`}>{t.downloadFile}</a>}
  </li>;
}
function IncomingConsent({ incoming, runtime, t, now }: { incoming: IncomingView; runtime: ClientModel; t: Text; now: number }) {
  const files = incoming.offer.manifest.entries.filter((entry) => entry.kind === 'file');
  const [selected, setSelected] = useState(() => new Set(files.map((file) => file.fileIndex)));
  const [accepting, setAccepting] = useState(false);
  const [alwaysTrust, setAlwaysTrust] = useState(false);
  const selectAll = useRef<HTMLInputElement>(null);
  const [checkingSpace, setCheckingSpace] = useState(false);
  const [spaceWarning, setSpaceWarning] = useState<InsufficientStorageError>();
  useEffect(() => {
    if (!desktopBridge() && !isNativeAndroid()) return;
    let disposed = false; setCheckingSpace(true); setSpaceWarning(undefined);
    void preflightNativeStorage(incoming.offer.manifest, [...selected]).catch((error: unknown) => {
      if (!disposed && error instanceof InsufficientStorageError) setSpaceWarning(error);
    }).finally(() => { if (!disposed) setCheckingSpace(false); });
    return () => { disposed = true; };
  }, [incoming.offer.manifest, selected]);
  const selectedFiles = files.filter((file) => selected.has(file.fileIndex));
  const selectedBytes = selectedFiles.reduce((total, file) => total + BigInt(file.size), 0n);
  useEffect(() => { if (selectAll.current) selectAll.current.indeterminate = selected.size > 0 && selected.size < files.length; }, [selected, files.length]);
  return <Sheet title={t.incoming} onClose={() => runtime.decline()}>
    <div className='incoming-sender'><span className='device-symbol'><DeviceIcon type={incoming.peer.type} /></span><div><h2 dir='auto'>{incoming.peer.name}</h2><span className='os-badge'>{incoming.peer.os}</span></div></div>
    <div className='selection-summary' role='status' aria-live='polite'>{isTextManifest(incoming.offer.manifest) && <strong>{t.textDrop}</strong>}<span>{selectedFiles.length} {t.of} {files.length} {t.filesSelected}</span><strong dir='ltr' className='bidi-isolate'>{formatBytes(selectedBytes)}</strong></div>
    {files.length >= 2 && <label className='incoming-select-all'><input ref={selectAll} type='checkbox' checked={selected.size === files.length} disabled={accepting} onChange={(event) => setSelected(new Set(event.target.checked ? files.map((file) => file.fileIndex) : []))} />{t.selectAll}</label>}
    <ul className='file-preview incoming-files'>{files.map((entry) => <li key={entry.fileIndex}><label><input type='checkbox' aria-label={entry.path} checked={selected.has(entry.fileIndex)} disabled={accepting} onChange={(event) => { const next = new Set(selected); if (event.target.checked) next.add(entry.fileIndex); else next.delete(entry.fileIndex); setSelected(next); }} /><FileIcon size={16} aria-hidden='true' /><bdi dir='ltr' className='bidi-isolate'>{entry.path}</bdi><small dir='ltr' className='bidi-isolate'>{formatBytes(BigInt(entry.size))}</small></label></li>)}</ul>
    {spaceWarning && <p role='alert'>{t === words.ar ? 'مساحة التخزين غير كافية. المطلوب:' : 'Not enough storage. Required:'} <bdi dir='ltr' className='bidi-isolate'>{formatBytes(spaceWarning.required)}</bdi> · {t === words.ar ? 'المتاح:' : 'Available:'} <bdi dir='ltr' className='bidi-isolate'>{formatBytes(spaceWarning.available)}</bdi></p>}
    <p className='consent-note'>{t.consentHint}</p><p className='expiry'>{t.expires} {Math.max(0, Math.ceil((incoming.expiresAt - now) / 1000))}s</p>
    <label className='incoming-trust'><input type='checkbox' checked={alwaysTrust} disabled={accepting} onChange={(event) => setAlwaysTrust(event.target.checked)} />{t.alwaysAcceptDevice}</label>
    <div className='consent-actions'><button autoFocus className='secondary-button' onClick={() => runtime.decline()}>{t.decline}</button><button className='primary-button' disabled={accepting || checkingSpace || !!spaceWarning || selectedFiles.length === 0 || now >= incoming.expiresAt} onClick={() => { setAccepting(true); void runtime.accept(selectedFiles.map((file) => file.fileIndex), alwaysTrust).finally(() => setAccepting(false)); }}>{accepting ? t.storage : <>{`${t.accept} ${selectedFiles.length} ${t.of} ${files.length} ${t.files} (`}<bdi dir='ltr' className='bidi-isolate'>{formatBytes(selectedBytes)}</bdi>)</>}</button></div>
  </Sheet>;
}
function CompletedFiles({ transfer, language, t }: { transfer: TransferView; language: Language; t: Text }) {
  const [expanded, setExpanded] = useState(false);
  const [folderError, setFolderError] = useState(false);
  const listId = useId();
  const files = transfer.httpDownloads;
  const label = t.viewReceivedFiles.replace('{count}', String(transfer.fileCount));
  const first = files?.find((file) => file.savedPath);
  const folder = first?.folderPath;
  return <>
    {transfer.fileCount === 1 && transfer.publishedUri && !files && <DesktopSavedFile path={transfer.publishedUri} mimeType={transfer.mimeType} language={language} />}
    <p className='muted text-sm'>{files?.some((file) => !file.savedPath) ? t.directFilesReady : transfer.downloadUrl ? t.browserSaved : t.diskSaved}</p>
    {transfer.fileCount > 1 && <div className='completed-file-actions'>
      {first?.savedPath && <button className='quiet-button' onClick={() => {
        setFolderError(false); const desktop = desktopBridge();
        void (desktop ? folder && desktop.openFolder ? desktop.openFolder(folder) : desktop.showInFolder(first.savedPath!) : LanternStorage.showInDownloads({ uri: first.savedPath!, ...(folder ? { folderPath: folder } : {}) })).catch(() => setFolderError(true));
      }}>{t.openFolder}</button>}
      <button className='secondary-button' aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded((value) => !value)}>{label}</button>
    </div>}
    {folderError && <p role='alert'>{t.fileUnavailable}</p>}
    <div id={listId} className={`accordion-grid${transfer.fileCount === 1 || expanded ? ' accordion-open' : ''}`}><div className='accordion-inner'>
      {(transfer.fileCount === 1 || expanded) && <>
        {files && <ul className='received-files completed-file-list' aria-label={label}>{files.map((file) => <li className='received-file' key={file.fileIndex}>
          <span className='received-file-name'><bdi className='bidi-isolate' dir='ltr'>{file.name}</bdi><small className='bidi-isolate' dir='ltr'>{formatBytes(BigInt(file.size ?? transfer.files?.find((entry) => entry.path === file.name)?.size ?? '0'))}</small></span>
          {file.skipped && <span className='muted' role='status'>{t.identicalSkipped}</span>}
          {file.savedPath ? <DesktopSavedFile compact={transfer.fileCount > 1} path={file.savedPath} mimeType={file.mime} language={language} /> : <a className='quiet-button compact-download' href={file.url} download={file.name.split('/').at(-1)}>{t.downloadFile}</a>}
        </li>)}</ul>}
        {!!transfer.receivedFiles?.length && <ul className='received-files completed-file-list' aria-label={label}>{transfer.receivedFiles.map((file) => <ReceivedDownload key={`${transfer.id}:${file.fileIndex}`} item={file} single={transfer.fileCount === 1} t={t} />)}</ul>}
      </>}
    </div></div>
    {transfer.downloadUrl && transfer.fileCount > 1 && <a className='primary-button export-button' href={transfer.downloadUrl} download='LanShare.zip'>{t.download}</a>}
  </>;
}
function Transfer({ transfer, t, language, cancel, pause, resume, discard, retry }: { transfer: TransferView; t: Text; language: Language; cancel: () => void; pause?: (() => void) | undefined; resume?: (() => void) | undefined; discard?: (() => void) | undefined; retry?: (() => void) | undefined }) {
  const p = transfer.progress;
  const done = transfer.state === 'complete';
  const failed = ['failed', 'interrupted', 'partial-failure', 'cancelled', 'declined'].includes(transfer.state);
  const completed = done ? 100 : Math.floor(p?.completedPercent ?? 0);
  const remaining = 100 - completed;
  const status = transfer.paused ? t.paused : transfer.reconnecting ? t.reconnecting : done ? t.complete : transfer.state === 'connecting' ? t.preparing : transfer.state === 'awaiting-consent' ? t.waiting : failed ? transfer.state === 'cancelled' ? t.cancelled : transfer.state === 'declined' ? t.declined : t.failed : transfer.direction === 'send' ? t.sending : t.receiving;
  return <section className={`transfer-panel ${failed ? 'transfer-error' : ''} ${done ? 'transfer-complete' : ''}`} aria-label={status}>
    <div className='flex items-center gap-3'><span className='transfer-icon'>{done ? <Check size={24} /> : <DeviceIcon type={transfer.peer.type} />}</span><div><p className='eyebrow'>{status}</p><h3 dir='auto'>{transfer.peer.name}</h3>{transfer.transportKind && <small className='muted bidi-isolate' dir='ltr' aria-label={t.activeTransport}>{transfer.transportKind === 'lan-http' ? 'Direct LAN HTTP' : transfer.transportKind === 'p2p' ? 'P2P' : 'LAN TCP'}</small>}</div></div>
    <div className='progress-heading'><strong dir='ltr' className='bidi-isolate'>{formatBytes(done ? p?.totalBytes ?? 0n : p?.bytesTransferred ?? 0n)} <span>/ {formatBytes(p?.totalBytes ?? 0n)}</span></strong><span>{completed}%</span></div>
    <div className={`progress-track ${!done && !failed && transfer.state === 'transferring' ? 'progress-active' : ''} ${transfer.paused ? 'progress-paused' : ''}`} role='progressbar' aria-valuemin={0} aria-valuemax={100} aria-valuenow={completed} aria-label={t.completed}><div style={{ transform: `scaleX(${completed / 100})` }} /></div>
    <p className='percentages'>{language === 'ar' ? `${t.completed} ${completed}% · ${t.remaining} ${remaining}%` : `${completed}% ${t.completed} · ${remaining}% ${t.remaining}`}</p>
    <div className='transfer-metrics'><div><span>{t.speed}</span><strong dir='ltr' className='bidi-isolate'>{formatSpeed(transfer.paused ? 0 : p?.speedBytesPerSec ?? 0, language)}</strong></div><div><span>{t.eta}</span><strong dir='ltr' className='bidi-isolate'>{formatEta(done ? 0 : transfer.paused ? null : p?.etaSeconds ?? null, language)}</strong></div></div>
    {transfer.kind === 'text' && <p className='muted'>{t.textDrop}</p>}{p && transfer.kind !== 'text' && <div className='current-file'><FileIcon size={15} /><span dir='ltr' className='bidi-isolate'>{p.currentFileName}</span><small className='file-counter'>{t.file} {Math.max(1, Math.min(transfer.acceptedFileIndices ? transfer.acceptedFileIndices.indexOf(p.currentFileIndex) + 1 : p.currentFileIndex + 1, p.totalFiles))} {t.of} {p.totalFiles}</small></div>}
    {transfer.batch && transfer.batch.failed.length > 0 && <p role='status'>{(transfer.direction === 'send' ? t.batchSent : t.batchReceived).replace('{completed}', String(transfer.batch.completed.length)).replace('{total}', String(transfer.fileCount)).replace('{failed}', String(transfer.batch.failed.length))}</p>}
    {transfer.detail && <p role='alert'>{transfer.detail.startsWith('Not enough storage:') ? t.insufficientStorage : language === 'ar' ? t.connectionFailed : transfer.detail}</p>}
    {!done && !failed && <div className='transfer-actions'>{transfer.transportKind === 'lan-http' && (transfer.paused || transfer.state === 'transferring') && <button className='secondary-button' onClick={transfer.paused ? resume : pause}>{transfer.paused ? t.resume : t.pause}</button>}<button className='quiet-button' onClick={cancel}>{t.cancel}</button></div>}
    {transfer.resumable && <div><p role='status'>{transfer.reconnecting ? (language === 'ar' ? `توقف عند ${completed}% — جاري محاولة الاستكمال...` : `Interrupted at ${completed}% — Reconnecting to resume...`) : ''}</p><button className='primary-button' onClick={resume} disabled={transfer.reconnecting}>{language === 'ar' ? `استكمال من ${completed}%` : `Resume from ${completed}%`}</button><button className='secondary-button' onClick={discard}>{language === 'ar' ? 'إلغاء وحذف' : 'Discard'}</button></div>}
    {failed && transfer.direction === 'send' && transfer.retryable && !transfer.resumable && <button className='primary-button' onClick={retry}>{t.retry}</button>}
    {done && <div className='verified'><ShieldCheck size={17} />{t.verified}</div>}
    {done && transfer.direction === 'receive' && transfer.kind !== 'text' && <CompletedFiles key={transfer.id} transfer={transfer} language={language} t={t} />}
  </section>;
}
function QrDisplay({ payload, label }: { payload: string; label: string }) {
  const [svg, setSvg] = useState('');
  useEffect(() => {
    let active = true;
    void import('qrcode').then((module) => module.toString(payload, {
      type: 'svg', errorCorrectionLevel: 'M', margin: 2, width: 220,
      color: { dark: '#102018', light: '#ffffff' }
    })).then((value) => { if (active) setSvg(value); }).catch(() => { if (active) setSvg(''); });
    return () => { active = false; };
  }, [payload]);
  return svg ? <div className='qr-frame' role='img' aria-label={label} dangerouslySetInnerHTML={{ __html: svg }} /> : <div className='qr-frame qr-placeholder' aria-label={label}><LoaderCircle className='spin' /></div>;
}

function CopyButton({ value, t, label }: { value: string; t: Text; label?: string }) {
  const [status, setStatus] = useState('');
  return <><button className='quiet-button' onClick={() => { void copyText(value).then(() => setStatus(t.copied)).catch(() => setStatus(t.copyFailed)); }}>{label ?? t.copy}</button><span className='copy-status' role='status'>{status}</span></>;
}
export function TextCard({ text, t }: { text: string; t: Text }) {
  const link = safeHttpLink(text);
  return <div className='text-drop-card'><p dir='auto'>{text}</p><div className='history-actions'><CopyButton value={text} t={t} />{link && <a className='quiet-button text-link' href={link} onClick={(event) => { event.preventDefault(); void openReceivedLink(link).catch(() => undefined); }} target='_blank' rel='noopener noreferrer' referrerPolicy='no-referrer'>{t.openLink}</a>}</div>{link && <a className='link-preview bidi-isolate' href={link} onClick={(event) => { event.preventDefault(); void openReceivedLink(link).catch(() => undefined); }} target='_blank' rel='noopener noreferrer' referrerPolicy='no-referrer' dir='ltr'>{link}</a>}<small className='muted'>{t.textSession}</small></div>;
}
function PhoneJoinSheet({ urls, t, onClose }: { urls: readonly string[]; t: Text; onClose: () => void }) {
  const [choice, setSelected] = useState(urls[0] ?? '');
  const selected = urls.includes(choice) ? choice : urls[0] ?? '';
  return <Sheet title={t.openPhone} onClose={onClose}><div className='pair-display'><p className='muted'>{t.phoneHint}</p>{selected && <QrDisplay payload={selected} label={t.openPhone} />}<label className='input-label' htmlFor='lan-address'>{t.lanAddress}</label>{urls.length > 1 ? <select id='lan-address' className='name-input bidi-isolate' dir='ltr' value={selected} onChange={(event) => setSelected(event.target.value)}>{urls.map((url) => <option key={url} value={url}>{url}</option>)}</select> : <p id='lan-address' className='name-input address-value bidi-isolate' dir='ltr'>{selected}</p>}<CopyButton value={selected} t={t} />{selected.startsWith('http:') && <p className='muted settings-empty'>{t.lanSecureHint}</p>}</div></Sheet>;
}
function GuestDropSheet({ session, language, t, onClose, embedded = false }: { session: DropSession; language: Language; t: Text; onClose: (clear: boolean) => void; embedded?: boolean }) {
  const [status, setStatus] = useState({ running: true, downloads: 0 });
  const [now, setNow] = useState(Date.now());
  const [error, setError] = useState(false);
  const [url, setUrl] = useState(session.urls[0] ?? '');
  const ar = language === 'ar';
  useEffect(() => {
    let active = true; let polling = false;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (!polling) { polling = true; void session.status().then((value) => { if (active) { setStatus((previous) => ({ ...previous, ...value })); setError(false); } }).catch(() => { if (active) setError(true); }).finally(() => { polling = false; }); }
    }, 1000);
    return () => { active = false; clearInterval(timer); };
  }, [session]);
  const seconds = Math.max(0, Math.ceil((session.expiresAt - now) / 1000));
  const stop = (clear = false) => { void session.stop().then(() => onClose(clear)).catch(() => setError(true)); };
  const content = <div className='pair-display'>
    {status.running && seconds > 0 && <QrDisplay payload={url} label={t.qrCode} />}
    {session.urls.length > 1 ? <select className='name-input bidi-isolate' aria-label={t.lanAddress} dir='ltr' value={url} onChange={(event) => setUrl(event.target.value)}>{session.urls.map((value) => <option key={value}>{value}</option>)}</select> : <p className='name-input address-value bidi-isolate' aria-label={t.lanAddress} dir='ltr'>{url}</p>}<CopyButton value={url} t={t} label={ar ? 'نسخ الرابط' : 'Copy Link'} />
    <p role='status'>{seconds}s · {!status.running || !seconds ? (ar ? 'انتهت المشاركة' : 'Sharing ended') : (ar ? 'جاهز للتنزيل' : 'Ready to download')} · {status.downloads} {ar ? 'تنزيلات مكتملة' : 'completed downloads'}</p>
    <p className='muted'>{ar ? 'افتح الرابط على نفس شبكة Wi-Fi. الرابط متاح لمن يملكه لمدة 10 دقائق.' : 'Open on the same Wi-Fi network. Anyone with this link can download for 10 minutes.'}</p>
    {error && <p role='alert'>{ar ? 'تعذر تحديث الرابط أو إيقافه.' : 'Could not update or stop the link. Try again.'}</p>}
    <button className='secondary-button' onClick={() => stop(true)}>{ar ? 'إيقاف المشاركة' : 'Stop Sharing'}</button>
  </div>;
  return embedded ? content : <Sheet title={ar ? 'مشاركة برابط مباشر' : 'Share via Direct Link'} onClose={() => onClose(false)}>{content}</Sheet>;
}
function cameraAvailable(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia &&
    typeof (window as Window & { BarcodeDetector?: unknown }).BarcodeDetector === 'function';
}
function CameraScanner({ onPayload, onClose, t }: { onPayload: (value: string) => void; onClose: () => void; t: Text }) {
  const video = useRef<HTMLVideoElement>(null);
  const onPayloadRef = useRef(onPayload);
  const onCloseRef = useRef(onClose);
  onPayloadRef.current = onPayload;
  onCloseRef.current = onClose;
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const Detector = (window as Window & { BarcodeDetector?: new (options: { formats: string[] }) => { detect(source: HTMLVideoElement): Promise<Array<{ rawValue: string }>> } }).BarcodeDetector;
    void (async () => {
      try {
        if (!Detector || !navigator.mediaDevices?.getUserMedia) throw new Error('Unavailable');
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        if (!active || !video.current) { stream.getTracks().forEach((track) => track.stop()); return; }
        video.current.srcObject = stream;
        await video.current.play();
        const detector = new Detector({ formats: ['qr_code'] });
        timer = setInterval(() => {
          if (!video.current) return;
          void detector.detect(video.current).then((codes) => { if (active && codes[0]?.rawValue) { onPayloadRef.current(codes[0].rawValue); onCloseRef.current(); } }).catch(() => setError(true));
        }, 350);
      } catch { if (active) setError(true); }
    })();
    return () => { active = false; if (timer) clearInterval(timer); stream?.getTracks().forEach((track) => track.stop()); };
  }, []);
  return <div className='scanner-panel'><video ref={video} playsInline muted aria-label={t.scanningQr} />{error && <p className='muted'>{t.cameraUnavailable}</p>}<button className='quiet-button' onClick={onClose}>{t.stopScan}</button></div>;
}

function PairingSheet({ state, runtime, t, now, onClose }: { state: ClientSnapshot; runtime: ClientModel; t: Text; now: number; onClose: () => void }) {
  const [mode, setMode] = useState<'display' | 'join'>('display');
  const [code, setCode] = useState('');
  const [payload, setPayload] = useState('');
  const [scan, setScan] = useState(false);
  useEffect(() => { runtime.createPair(); }, [runtime]);
  const remaining = state.pairTicket ? Math.max(0, Math.ceil((state.pairTicket.expiresAt - now) / 1000)) : 0;
  return <Sheet title={t.pairTitle} onClose={onClose}>
    <div className='panel-tabs' role='tablist'>
      <button role='tab' aria-selected={mode === 'display'} onClick={() => setMode('display')}>{t.displayCode}</button>
      <button role='tab' aria-selected={mode === 'join'} onClick={() => setMode('join')}>{t.joinCode}</button>
    </div>
    {mode === 'display' ? <div className='pair-display'>
      {state.pairTicket && remaining > 0 ? <>
        <p className='muted'>{t.pairInstructions}</p>
        <p className='eyebrow'>{t.pairingCode}</p>
        <strong className='pair-code bidi-isolate' dir='ltr'>{state.pairTicket.code}</strong>
        <p className='expiry'>{t.pairExpires} <bdi>{remaining}s</bdi></p>
        <QrDisplay payload={state.pairTicket.qrPayload} label={t.qrCode} />
      </> : <><p className='muted'>{state.pairMessage === 'pairExpired' ? t.pairExpired : t.pairInstructions}</p>
        <button className='primary-button' onClick={() => runtime.createPair()}>{t.generateCode}</button></>}
    </div> : <form className='join-form' onSubmit={(event) => { event.preventDefault(); runtime.joinPairCode(code); }}>
      <label className='input-label' htmlFor='pair-code'>{t.pairCodeLabel}</label>
      <input autoComplete='one-time-code' inputMode='numeric' pattern='[0-9]{4}' maxLength={4} id='pair-code' className='pair-input bidi-isolate' dir='ltr' value={code} onChange={(event) => setCode(event.target.value.replace(/[^0-9]/gu, '').slice(0, 4))} />
      <button className='primary-button w-full' type='submit' disabled={code.length !== 4}>{t.join}</button>
      <label className='input-label' htmlFor='pair-payload'>{t.qrPasteLabel}</label>
      <textarea id='pair-payload' className='payload-input' value={payload} onChange={(event) => setPayload(event.target.value)} placeholder={t.qrPasteHint} />
      <button className='secondary-button w-full' type='button' disabled={!payload.trim()} onClick={() => runtime.joinPairQr(payload)}>{t.join}</button>
      {cameraAvailable() && (scan ? <CameraScanner onPayload={(value) => { setPayload(value); runtime.joinPairQr(value); }} onClose={() => setScan(false)} t={t} /> : <button className='quiet-button scan-button' type='button' onClick={() => setScan(true)}>{t.scanningQr}</button>)}
    </form>}
    {state.pairPending && <p className='pair-notice'>{t.pairPending}</p>}
    {state.pairMessage && state.pairMessage !== 'pairPending' && <p className={state.pairMessage === 'pairSuccess' ? 'pair-notice' : 'pair-error'} role='status'>{t[state.pairMessage]}</p>}
  </Sheet>;
}

function PairRequestSheet({ request, runtime, t, now }: { request: NonNullable<ClientSnapshot['pairRequest']>; runtime: ClientModel; t: Text; now: number }) {
  const seconds = Math.max(0, Math.ceil((request.expiresAt - now) / 1000));
  return <Sheet title={t.approvePair} onClose={() => runtime.respondPair(request.requestId, false)}>
    <div className='incoming-sender'><span className='device-symbol'><DeviceIcon type={request.from.type} /></span><div><h2 dir='auto'>{request.from.name}</h2><span className='os-badge'>{request.from.os}</span></div></div>
    <p className='muted'>{t.pairRequester}</p><p className='expiry'>{t.expires} <bdi>{seconds}s</bdi></p>
    <div className='consent-actions'><button className='secondary-button' onClick={() => runtime.respondPair(request.requestId, false)}>{t.reject}</button><button className='primary-button' disabled={!seconds} onClick={() => runtime.respondPair(request.requestId, true)}>{t.approve}</button></div>
  </Sheet>;
}

function SettingsSheet({ state, runtime, t, onClose, android }: { state: ClientSnapshot; runtime: ClientModel; t: Text; onClose: () => void; android: boolean }) {
  const [groupLooseFiles, setGroupLooseFiles] = useState(() => readPreference('groupLooseFiles') !== 'false');
  const [organization, setOrganization] = useState<ReceiveOrganization>(() => { const value = readPreference('receiveOrganization'); return value === 'sender' || value === 'type' ? value : 'off'; });
  const [organizationSaving, setOrganizationSaving] = useState(false);
  const [organizationError, setOrganizationError] = useState(false);
  const [speedLimit, setSpeedLimit] = useState(() => readPreference('transferSpeedLimit') ?? '0');
  const [sizeLimit, setSizeLimit] = useState(() => readPreference('autoAcceptSizeLimit') ?? 'unlimited');
  const [speedSaving, setSpeedSaving] = useState(false);
  const [speedError, setSpeedError] = useState(false);
  const [groupSaving, setGroupSaving] = useState(false);
  const [groupError, setGroupError] = useState(false);
  useEffect(() => { let mounted = true; void desktopBridge()?.getSettings().then((value) => { if (mounted) { setGroupLooseFiles(value.groupLooseFiles !== false); setOrganization(value.receiveOrganization ?? 'off'); savePreference('receiveOrganization', value.receiveOrganization ?? 'off'); if (value.transferSpeedLimit !== undefined) { setSpeedLimit(String(value.transferSpeedLimit)); savePreference('transferSpeedLimit', String(value.transferSpeedLimit)); } } }).catch(() => undefined); return () => { mounted = false; }; }, []);
  const [sound, setSound] = useState(() => soundEffectsEnabled(android));
  const language = t === words.ar ? 'ar' : 'en';
  const [serverUrl, setServerUrl] = useState(state.serverOverride ?? '');
  const transferBusy = !!state.active && !['complete', 'declined', 'cancelled', 'interrupted', 'partial-failure', 'failed'].includes(state.active.state);
  const [serverUrlStatus, setServerUrlStatus] = useState('');
  return <Sheet title={t.settings} onClose={onClose}>
    <FriendlyNameSettings state={state} runtime={runtime} language={language} />
    <AndroidBackgroundSettings language={language} />
    {!android && <><label className='input-label' htmlFor='receive-organization'>{t.organizeReceived}</label>
    <select id='receive-organization' className='name-input' value={organization} disabled={organizationSaving || transferBusy} onChange={(event) => {
      const value = event.target.value as ReceiveOrganization; setOrganizationSaving(true); setOrganizationError(false);
      void (desktopBridge()?.setReceiveOrganization?.(value) ?? Promise.resolve()).then(() => { setOrganization(value); savePreference('receiveOrganization', value); }).catch(() => setOrganizationError(true)).finally(() => setOrganizationSaving(false));
    }}><option value='off'>{t.organizeOff}</option><option value='sender'>{t.organizeSender}</option><option value='type'>{t.organizeType}</option></select>
    {organizationError && <p role='alert'>{t.organizeFailed}</p>}
    <details className='diagnostics-card'><summary>{t.keyboardShortcuts}</summary><div className='accordion-grid'><div className='accordion-inner'><ul className='shortcut-list'>{([['Ctrl+O', t.shortcutFiles], ['Ctrl+Shift+O', t.shortcutFolders], ['Ctrl+T', t.shortcutText], ['Ctrl+H', t.shortcutHistory], ['Ctrl+,', t.shortcutSettings], ['Esc', t.shortcutClose]]).map(([key, label]) => <li key={key}><kbd dir='ltr'>{key}</kbd><span>{label}</span></li>)}</ul></div></div></details></>}
    <label className='input-label' htmlFor='transfer-speed-limit'>{t.transferSpeedLimit}</label>
    <select id='transfer-speed-limit' className='name-input' value={speedLimit} disabled={speedSaving || transferBusy} onChange={(event) => {
      const value = event.target.value; setSpeedSaving(true); setSpeedError(false);
      void (desktopBridge()?.setTransferSpeedLimit?.(Number(value)) ?? Promise.resolve()).then(() => { setSpeedLimit(value); savePreference('transferSpeedLimit', value); }).catch(() => setSpeedError(true)).finally(() => setSpeedSaving(false));
    }}><option value='0'>{t.unlimited}</option><option value='10000000'>{t.speed10}</option><option value='25000000'>{t.speed25}</option></select>
    {speedError && <p role='alert'>{t.speedLimitFailed}</p>}
    <label className='input-label' htmlFor='connection-mode'>{t.connectionMode}</label>
    <select id='connection-mode' className='name-input' value={state.connectionMode ?? 'lan'} disabled={transferBusy} onChange={(event) => runtime.setConnectionMode?.(event.target.value as 'auto' | 'lan' | 'cloud')}>
      <option value='auto'>{t.modeAuto}</option><option value='lan'>{t.modeLan}</option><option value='cloud'>{t.modeCloud}</option>
    </select>
    <p className='muted settings-empty'>{t.connectionModeHint}</p>
    <label className='visibility-toggle'><span><strong>{t.preferLocalTcp}</strong><small>{t.preferLocalTcpHint}</small></span><input type='checkbox' role='switch' aria-label={t.preferLocalTcp} checked={state.preferLocalTcp ?? true} onChange={(event) => runtime.setPreferLocalTcp?.(event.target.checked)} /></label>
    {state.connectionMode !== 'cloud' && <button className='secondary-button' disabled={transferBusy || state.discovering} onClick={() => runtime.rescanLan?.()}>{state.discovering ? t.scanningLan : t.rescanLan}</button>}
    {isNativeAndroid() && <button className='secondary-button' disabled={transferBusy || state.hostingOffline} onClick={() => runtime.hostOfflineRoom?.()}><Wifi size={17} />{t.hostOfflineRoom}</button>}
    {state.status === 'online' && state.connectionRoute && <p className='pair-notice' role='status'>{state.hostingOffline ? t.hostingOffline : state.connectionRoute === 'lan' ? t.lanLocal : t.cloudSignaling}</p>}
    <h2 className='settings-subtitle'>{t.visibility}</h2>
    <label className='visibility-toggle'><span><strong>{t.visibility}</strong><small>{state.visibility === 'trusted' ? t.trustedOnly : t.everyone}</small></span><input type='checkbox' role='switch' aria-label={t.trustedOnly} checked={state.visibility === 'trusted'} onChange={(event) => runtime.setVisibility(event.target.checked ? 'trusted' : 'network')} /></label>
    <label className='visibility-toggle'><span><strong>{t.autoCopyTrusted}</strong><small>{t.autoAcceptHint}</small></span><input type='checkbox' role='switch' aria-label={t.autoCopyTrusted} checked={state.autoCopyTrustedText ?? false} onChange={(event) => runtime.setAutoCopyTrustedText?.(event.target.checked)} /></label>
    <h2 className='settings-subtitle'>{t.autoAcceptTrusted}</h2>
    <label className='visibility-toggle'><span><strong>{t.autoAcceptTrusted}</strong><small>{t.autoAcceptHint}</small></span><input type='checkbox' role='switch' aria-label={t.autoAcceptTrusted} checked={state.autoAcceptTrusted ?? false} onChange={(event) => runtime.setAutoAcceptTrusted?.(event.target.checked)} /></label>
    <label className='visibility-toggle'><span><strong>{t.soundEffects}</strong><small>{t.soundHint}</small></span><input type='checkbox' role='switch' aria-label={t.soundEffects} checked={sound} onChange={(event) => { setSound(event.target.checked); saveSoundEffects(event.target.checked); }} /></label>
    <label className='visibility-toggle'><span><strong>{t.groupLooseFiles}</strong></span><input type='checkbox' role='switch' aria-label={t.groupLooseFiles} checked={groupLooseFiles} disabled={groupSaving || transferBusy} onChange={(event) => {
      const enabled = event.target.checked; setGroupSaving(true); setGroupError(false);
      void (desktopBridge()?.setGroupLooseFiles?.(enabled) ?? Promise.resolve()).then(() => { setGroupLooseFiles(enabled); savePreference('groupLooseFiles', String(enabled)); }).catch(() => setGroupError(true)).finally(() => setGroupSaving(false));
    }} /></label>{groupError && <p role='alert'>{t.groupLooseFilesFailed}</p>}
    <h2 className='settings-subtitle'>{t.trustedDevices}</h2>
    <label className='input-label' htmlFor='auto-accept-size-limit'>{t.autoAcceptSizeLimit}</label>
    <select id='auto-accept-size-limit' className='name-input' value={sizeLimit} onChange={(event) => { const value = event.target.value; setSizeLimit(value); savePreference('autoAcceptSizeLimit', value); }}><option value='unlimited'>{t.alwaysNoLimit}</option><option value='100'>{t.upTo100}</option><option value='500'>{t.upTo500}</option></select>
    <TrustedDeviceSettings state={state} runtime={runtime} language={language} />
    {state.trustedPeers.length > 0 && <><h3 className='settings-subtitle'>{language === 'ar' ? 'أسرار الربط المحفوظة' : 'Saved pairings'}</h3><ul className='trusted-list'>{state.trustedPeers.map((item) => <li key={item.token}><span className='device-symbol'><DeviceIcon type={item.peer.type} size={20} /></span><span className='trusted-copy'><strong dir='auto'>{item.peer.name}</strong><small>{item.peer.os}</small></span><button className='quiet-button' onClick={() => runtime.forgetTrusted(item.token)}>{t.revoke}</button></li>)}</ul></>}
    <h2 className='settings-subtitle'>{language === 'ar' ? 'البيانات المنقولة محليًا' : 'Offline transfers'}</h2>
    <p className='muted settings-empty' dir='auto'>{formatLanSavings(state.lanBytesSaved ?? '0', language)}</p>
    <button className='quiet-button' onClick={() => runtime.resetLanBytesSaved?.()}>{language === 'ar' ? 'إعادة تعيين العداد' : 'Reset data-saved counter'}</button>
    <UpdateSettings language={language} /><DesktopSettings language={language} />
    <details className='diagnostics-card settings-advanced'><summary>{t.advanced}</summary><div className='accordion-grid'><div className='accordion-inner'>
    <p className='muted settings-empty'>{t.serverUrlHint}</p>
    <label className='input-label' htmlFor='server-url'>{t.serverUrl}</label>
    <input id='server-url' className='name-input bidi-isolate' type='url' dir='ltr' autoCapitalize='none' spellCheck={false} value={serverUrl} onChange={(event) => setServerUrl(event.target.value)} />
    <button className='secondary-button' disabled={transferBusy} onClick={() => {
      const saved = runtime.setServerUrl(serverUrl);
      setServerUrlStatus(saved ? t.serverUrlSaved : t.invalidServerUrl);
      if (saved) setServerUrl(runtime.getSnapshot().serverOverride ?? '');
    }}>{t.saveServerUrl}</button>
    {serverUrlStatus && <p className='pair-notice' role='status'>{serverUrlStatus}</p>}
      <DiagnosticsCard state={state} runtime={runtime} language={language} copy={copyText} />
      <QuickSelfCheck state={state} language={language} /><DesktopDiagnostics language={language} />
    </div></div></details>
    <small className='settings-version bidi-isolate' dir='ltr'>LanShare v{APP_VERSION}</small>
  </Sheet>;
}
function HistorySection({ history, runtime, t, language, adapter, android, busy, onForward }: { history: readonly TransferHistoryEntry[]; runtime: ClientModel; t: Text; language: Language; adapter?: PlatformAdapter | undefined; android: boolean; busy: boolean; onForward: (entry: TransferHistoryEntry) => Promise<void> }) {
  const [filter, setFilter] = useState<HistoryFilter>('all');
  const [query, setQuery] = useState('');
  const [forwarding, setForwarding] = useState(false);
  const [forwardError, setForwardError] = useState(false);
  const filtered = filterHistory(history, filter, query);
  const statusText: Record<TransferHistoryEntry['status'], string> = { complete: t.statusComplete, cancelled: t.statusCancelled, declined: t.statusDeclined, interrupted: t.statusInterrupted, 'partial-failure': t.statusFailed, failed: t.statusFailed };
  return <section className='history-section'>
    <div className='section-heading'><h2>{t.recentTransfers}<span className='count-badge'>{history.length}</span></h2>{history.length > 0 && <button className='quiet-button' onClick={() => runtime.clearHistory()}>{t.clearHistory}</button>}</div>
    {history.length > 0 && <><p className='muted settings-empty'>{language === 'ar' ? 'مسح السجل يزيل القائمة فقط ولا يحذف الملفات المحفوظة من القرص أو المعرض.' : 'Clearing history removes only this list. Saved files on disk or in Gallery are never deleted.'}</p><div className='history-tools'><div className='history-filters' role='group' aria-label={language === 'ar' ? 'نوع النقل' : 'Transfer type'}>{(['all', 'files', 'text'] as const).map((value) => <button key={value} className='quiet-button' aria-pressed={filter === value} onClick={() => setFilter(value)}>{language === 'ar' ? { all: 'الكل', files: 'ملفات', text: 'نصوص' }[value] : { all: 'All', files: 'Files', text: 'Text' }[value]}</button>)}</div><input className='name-input history-search' type='search' dir='auto' aria-label={language === 'ar' ? 'البحث في السجل' : 'Search history'} placeholder={language === 'ar' ? 'اسم الملف أو الجهاز أو النص' : 'Filename, peer or text'} value={query} onChange={(event) => setQuery(event.target.value)} /></div></>}
    {forwardError && <p className='muted settings-empty' role='alert'>{language === 'ar' ? 'الملف غير متاح. ربما تم نقله أو حذفه؛ اختره مجددًا.' : 'File unavailable. It may have been moved or deleted; choose it again.'}</p>}
    {!filtered.length ? <p className='history-empty'>{history.length ? (language === 'ar' ? 'لا توجد نتائج' : 'No matching transfers') : t.noHistory}</p> : <div className='history-list'>{filtered.map((entry) => <article className='history-item' key={entry.id}>
      <div className='history-top'><span className={'status-badge status-' + entry.status}>{statusText[entry.status]}</span><time dateTime={new Date(entry.timestamp).toISOString()}>{new Intl.DateTimeFormat(language === 'ar' ? 'ar' : 'en', { dateStyle: 'medium', timeStyle: 'short' }).format(entry.timestamp)}</time></div>
      <strong className='history-name bidi-isolate' dir='ltr'>{entry.kind === 'text' ? t.textDrop : entry.primaryName || entry.peerName}</strong>
      <p className='history-meta'><bdi>{entry.direction === 'send' ? t.sent : t.received}</bdi> · <bdi>{entry.peerName}</bdi> · {entry.fileCount} {t.transferCount} · {entry.folderCount} {t.folderCount} · <bdi dir='ltr' className='bidi-isolate'>{formatBytes(BigInt(entry.totalBytes))}</bdi></p>
      <p className='history-meta'><bdi dir='ltr' className='bidi-isolate'>{entry.transport ?? '—'}</bdi> · <bdi dir='ltr' className='bidi-isolate'>{formatSpeed(entry.averageSpeed ?? Number.NaN, language)}</bdi></p>
      {!!entry.files?.length && <ul className='file-preview'>{entry.files.map((file, index) => <li key={`${index}:${file.path}`}><bdi dir='ltr' className='bidi-isolate'>{file.path}</bdi><small dir='ltr' className='bidi-isolate'>{formatBytes(BigInt(file.size))}</small></li>)}</ul>}
      {entry.savedPaths?.map((path) => <div className='history-actions' key={path}>{!(path === entry.publishedUri && (adapter?.openFile || adapter?.showInFolder)) && <DesktopSavedFile path={path} mimeType={entry.mimeType} language={language} />}</div>)}
      {entry.kind === 'text' && entry.direction === 'send' && entry.text !== undefined && <div className='text-drop-card'><p dir='auto'>{entry.text}</p></div>}
      {entry.kind === 'text' && entry.direction === 'receive' && entry.status === 'complete' && entry.text !== undefined && <TextCard text={entry.text} t={t} />}
      {canForwardHistory(entry, android) && <div className='history-actions'><button className='quiet-button' disabled={busy || forwarding} onClick={() => { setForwardError(false); setForwarding(true); void onForward(entry).catch(() => setForwardError(true)).finally(() => setForwarding(false)); }}>{language === 'ar' ? 'إعادة إرسال' : entry.kind === 'text' ? 'Load in Composer' : 'Forward'}</button></div>}
      {!!entry.skippedPaths?.length && <p role='status'>{language === 'ar' ? 'تم التحقق وتخطي الملفات المطابقة' : 'Identical files verified and skipped'}: {entry.skippedPaths.length}</p>}
      {entry.verified && <span className='verified history-verified'><ShieldCheck size={15} />{t.verifiedBadge}</span>}
      {entry.publishedUri && (adapter?.openFile || adapter?.showInFolder) && <div className='history-actions'>{adapter.openFile && <button className='quiet-button' onClick={() => { void Promise.resolve().then(() => adapter.openFile?.(entry)).catch(() => setForwardError(true)); }}>{t.openFile}</button>}{adapter.showInFolder && <button className='quiet-button' onClick={() => { void Promise.resolve().then(() => adapter.showInFolder?.(entry)).catch(() => setForwardError(true)); }}>{t.showInFolder}</button>}</div>}
    </article>)}</div>}
  </section>;
}
export function App({ runtime, platformAdapter, androidBridge }: { runtime: ClientModel; platformAdapter?: PlatformAdapter; androidBridge?: AndroidClientBridge }) {
  const backStack = useRef(new BackNavigationStack());
  const [transferGuard, setTransferGuard] = useState(false);
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot);
  const [language, setLanguage] = useState<Language>(() => readPreference('language') === 'ar' ? 'ar' : 'en');
  const [theme, setTheme] = useState(() => readPreference('theme') || 'system');
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const [selection, setSelection] = useState<SourceTree | null>(null);
  const selectionRef = useRef<SourceTree | null>(null);
  const mounted = useRef(true);
  const [selectedPeer, setSelectedPeer] = useState('');
  const [multi, setMulti] = useState(false);
  const [selectedPeers, setSelectedPeers] = useState<string[]>([]);
  const [guestDrop, setGuestDrop] = useState<DropSession | null>(null);
  const [guestOpen, setGuestOpen] = useState(false);
  const [qrTab, setQrTab] = useState<'send' | 'receive'>('send');
  const guestRef = useRef<DropSession | null>(null);
  const [creatingDrop, setCreatingDrop] = useState(false);
  const [dropError, setDropError] = useState(false);
  useEffect(() => () => { void guestRef.current?.stop().catch(() => undefined); }, []);
  useEffect(() => {
    if (!guestDrop) return;
    let active = true; let polling = false;
    const timer = setInterval(() => {
      if (Date.now() >= guestDrop.expiresAt) { active = false; clearInterval(timer); void guestDrop.stop().catch(() => undefined); guestRef.current = null; setGuestDrop(null); setGuestOpen(false); return; }
      if (polling) return;
      polling = true;
      void guestDrop.status().then((status) => { if (active && status.running === false) { active = false; clearInterval(timer); void guestDrop.stop().catch(() => undefined); guestRef.current = null; setGuestDrop(null); setGuestOpen(false); } }).catch(() => undefined).finally(() => { polling = false; });
    }, 1000);
    return () => { active = false; clearInterval(timer); };
  }, [guestDrop]);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(state.profile.name);
  const [dragging, setDragging] = useState(false);
  const [localError, setLocalError] = useState(false);
  const [textError, setTextError] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [pairing, setPairing] = useState(false);
  const [settings, setSettings] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [clipboardReading, setClipboardReading] = useState(false);
  const [clipboardMessage, setClipboardMessage] = useState<'clipboardEmpty' | 'clipboardUnavailable' | 'clipboardPeerUnavailable'>();
  const [clipboardStaged, setClipboardStaged] = useState(false);
  const [textComposer, setTextComposer] = useState(false);
  const [textDraft, setTextDraft] = useState('');
  const [phoneJoin, setPhoneJoin] = useState(false);
  const [lanUrls, setLanUrls] = useState<string[]>([]);
  const [networkRevision, setNetworkRevision] = useState(0);
  const files = useRef<HTMLInputElement>(null);
  const folders = useRef<HTMLInputElement>(null);
  const backHandler = useRef<() => void>(() => {});
  const incomingHaptic = useRef('');
  const verifiedHaptics = useRef(new Set<string>());
  const failedHaptics = useRef(new Set<string>());
  const t = words[language];
  const receive = useGuestReceive(state, runtime, language, t.guestBrowser);
  const guestOffer = receive.offers.find((offer) => offer.state === 'pending');
  const textBytes = new TextEncoder().encode(textDraft).byteLength;
  const nativeAndroid = currentPlatform() === 'android' || !!androidBridge;
  const dark = theme === 'dark' || theme === 'system' && systemDark;
  const busy = !!state.active && !['complete', 'declined', 'cancelled', 'interrupted', 'partial-failure', 'failed'].includes(state.active.state);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; void selectionRef.current?.close().catch(() => undefined); }; }, []);
  useEffect(() => { runtime.start(); return () => runtime.stop(); }, [runtime]);
  useEffect(() => {
    const leave = () => runtime.stop();
    const restore = (event: PageTransitionEvent) => { if (event.persisted) runtime.start(); };
    window.addEventListener('pagehide', leave);
    window.addEventListener('beforeunload', leave);
    window.addEventListener('pageshow', restore);
    return () => {
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('beforeunload', leave);
      window.removeEventListener('pageshow', restore);
    };
  }, [runtime]);
  useEffect(() => busy && !nativeAndroid ? keepScreenAwake() : undefined, [busy, nativeAndroid]);
  useEffect(() => desktopBridge()?.onClipboard?.((value) => {
    const current = runtime.getSnapshot();
    if (value.targetPeerId) {
      if (current.status !== 'online' || current.connectionRoute !== 'lan' || current.connectionMode === 'cloud' || !current.devices.some((peer) => peer.id === value.targetPeerId)) { setClipboardMessage('clipboardPeerUnavailable'); return; }
      closeSelection(); setSelectedPeer(value.targetPeerId); setClipboardStaged(true); setMulti(false);
    }
    if (!value.png && !value.text?.trim()) { setClipboardMessage('clipboardEmpty'); return; }
    if (value.text) { setTextDraft(value.text); setTextComposer(true); setTextError(false); }
    else if (value.png) {
      const bytes = Uint8Array.from(atob(value.png), (character) => character.charCodeAt(0));
      const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
      try { stage(selectFiles([new File([bytes], `clipboard-${stamp}.png`, { type: 'image/png' })])); setTextComposer(false); } catch { setLocalError(true); }
    }
  }), []);
  useEffect(() => watchDesktopLaunchFiles((tree) => { stage(tree); setTextComposer(false); setLocalError(false); }, () => setLocalError(true)), []);
  useEffect(() => {
    if (nativeAndroid) return;
    return watchDesktopInput({
      busy: false,
      files: (tree) => { stage(tree); setTextComposer(false); setLocalError(false); },
      text: (value) => { setTextDraft(value); setTextComposer(true); setTextError(false); },
      dragging: setDragging,
      error: () => setLocalError(true),
    });
  }, [busy, nativeAndroid]);
  useEffect(() => {
    setLanUrls([]);
    if (state.status !== 'online' || state.connectionRoute !== 'lan' || isNativeAndroid()) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    void fetch(`${guestReceiveBase(state.serverUrl)}/api/lan-info`, { signal: controller.signal, cache: 'no-store', credentials: 'same-origin' }).then(async (response) => {
      if (!response.ok) return;
      const data: unknown = await response.json();
      if (!data || typeof data !== 'object' || !('urls' in data) || !Array.isArray(data.urls)) return;
      const urls = data.urls.slice(0, 16).flatMap((value: unknown) => {
        if (typeof value !== 'string' || !safeHttpLink(value)) return [];
        const url = new URL(value);
        if (!/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(url.hostname)) return [];
        // Use the UI listener (including development HTTPS), not the signaling port.
        if (location.protocol === 'https:' || location.port === '5173') { url.protocol = location.protocol; url.port = location.port; }
        url.pathname = '/'; url.search = ''; url.hash = '';
        return [url.href];
      });
      if (!controller.signal.aborted) setLanUrls([...new Set(urls)]);
    }).catch(() => undefined).finally(() => clearTimeout(timer));
    return () => { controller.abort(); clearTimeout(timer); };
  }, [state.status, state.serverUrl, state.connectionRoute, networkRevision]);
  useEffect(() => {
    let disposed = false;
    const recover = () => {
      if (disposed) return;
      const current = runtime.getSnapshot();
      const active = current.active && !['complete', 'declined', 'cancelled', 'interrupted', 'partial-failure', 'failed'].includes(current.active.state);
      if (active || current.incoming || current.pairTicket || current.pairRequest || current.pairPending || current.discovering) return;
      if (runtime.recoverLan) runtime.recoverLan();
      else if (current.status === 'stopped' || current.status === 'reconnecting') runtime.rescanLan?.();
    };
    const stopDesktop = desktopBridge()?.onNetworkRefresh?.(() => { setNetworkRevision((value) => value + 1); recover(); });
    window.addEventListener('online', recover);
    const listener = isNativeAndroid() ? LanternNativeUi.addListener('resume', recover) : undefined;
    const networkListener = isNativeAndroid() ? LanternNativeUi.addListener('networkChanged', () => { setNetworkRevision((value) => value + 1); recover(); }) : undefined;
    void listener?.catch(() => undefined); void networkListener?.catch(() => undefined);
    return () => { disposed = true; stopDesktop?.(); window.removeEventListener('online', recover); void listener?.then((handle) => handle.remove()).catch(() => undefined); void networkListener?.then((handle) => handle.remove()).catch(() => undefined); };
  }, [runtime]);
  useEffect(() => { if (networkRevision > 0 && !busy) runtime.recoverLan?.(); }, [runtime, networkRevision, busy]);
  useEffect(() => { document.documentElement.lang = language; document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr'; savePreference('language', language); }, [language]);
  useEffect(() => { document.documentElement.dataset['theme'] = dark ? 'dark' : 'light'; }, [dark]);
  useEffect(() => { const media = window.matchMedia('(prefers-color-scheme: dark)'); const update = () => setSystemDark(media.matches); media.addEventListener('change', update); return () => media.removeEventListener('change', update); }, []);
  useEffect(() => { folders.current?.setAttribute('webkitdirectory', ''); }, []);
  useEffect(() => { if (!state.incoming && !state.pairTicket && !state.pairPending && !state.pairRequest) return; setNow(Date.now()); const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [state.incoming, state.pairTicket, state.pairPending, state.pairRequest]);
  useEffect(() => {
    if (!androidBridge) return;
    return watchForSharedFiles(androidBridge, (tree) => {
      stage(tree);
      setLocalError(false);
    }, (reason) => { if (reason === 'text') setTextError(true); else setLocalError(true); }, (text) => { setTextDraft(text); setTextComposer(true); setLocalError(false); setTextError(false); });
  }, [androidBridge]);
  const backHandlerEnabled = !!(textComposer || textDraft || phoneJoin || guestOpen || selection || renaming || settings || pairing || state.pairRequest || state.incoming || state.problem || multi || busy || transferGuard || state.queue?.length);
  useEffect(() => {
    if (!androidBridge) return;
    void androidBridge.ui.setBackHandlerEnabled({ enabled: backHandlerEnabled }).catch(() => undefined);
  }, [androidBridge, backHandlerEnabled]);
  useEffect(() => {
    if (!androidBridge) return;
    let disposed = false;
    let listener: { remove(): Promise<void> } | undefined;
    void androidBridge.ui.addListener('backButton', () => backHandler.current()).then((handle) => {
      if (disposed) void handle.remove(); else listener = handle;
    }).catch(() => undefined);
    return () => { disposed = true; void listener?.remove(); void androidBridge.ui.setBackHandlerEnabled({ enabled: false }).catch(() => undefined); };
  }, [androidBridge]);
  useEffect(() => {
    const incomingId = state.incoming?.offer.transferId;
    if (!incomingId || incomingHaptic.current === incomingId) return;
    incomingHaptic.current = incomingId;
    if (nativeAndroid) void (androidBridge?.ui ?? LanternNativeUi).haptic({ kind: 'offer' }).catch(() => undefined);
    else void playChime('offer');
  }, [androidBridge, state.incoming]);
  useEffect(() => {
    const active = state.active;
    if (active?.state !== 'complete' || !active.verified || verifiedHaptics.current.has(active.id)) return;
    verifiedHaptics.current.add(active.id);
    void completionFeedback(nativeAndroid, () => (androidBridge?.ui ?? LanternNativeUi).haptic({ kind: 'complete' }));
  }, [androidBridge, state.active]);
  useEffect(() => {
    const active = state.active;
    if (!nativeAndroid || !active || !['failed', 'cancelled', 'interrupted', 'partial-failure', 'declined'].includes(active.state) || failedHaptics.current.has(active.id)) return;
    failedHaptics.current.add(active.id);
    void (androidBridge?.ui ?? LanternNativeUi).haptic({ kind: 'error' }).catch(() => undefined);
  }, [androidBridge, nativeAndroid, state.active]);
  function stage(tree: SourceTree) {
    if (!mounted.current) { void tree.close().catch(() => undefined); return; }
    try { const next = appendStaged(selectionRef.current, tree); selectionRef.current = next; setSelection(next); setLocalError(false); }
    catch { void tree.close().catch(() => undefined); setLocalError(true); }
  }
  useEffect(() => { if (!clipboardMessage) return; const timer = setTimeout(() => setClipboardMessage(undefined), 4000); return () => clearTimeout(timer); }, [clipboardMessage]);
  async function sendClipboard() {
    if (clipboardReading) return;
    setClipboardReading(true); setClipboardMessage(undefined);
    try {
      const payload = await readHomeClipboard();
      if (!mounted.current) return;
      if (!payload?.png && !payload?.text?.trim()) { setClipboardMessage('clipboardEmpty'); return; }
      const preferred = preferredClipboardPeer(runtime.getSnapshot());
      setSelectedPeer(preferred?.id ?? ''); setClipboardStaged(true); setMulti(false);
      if (payload.png) {
        const bytes = Uint8Array.from(atob(payload.png), (character) => character.charCodeAt(0));
        if (bytes.length > 32 * 1024 * 1024) throw new Error('Clipboard image too large');
        closeSelection(); stage(selectFiles([new File([bytes], `clipboard-${new Date().toISOString().replace(/[:.]/gu, '-')}.png`, { type: 'image/png' })])); setTextComposer(false);
      } else if (payload.text) {
        if (new TextEncoder().encode(payload.text).byteLength > MAX_TEXT_BYTES) throw new Error('Clipboard text too large');
        closeSelection(); setTextDraft(payload.text); setTextComposer(true); setTextError(false);
      }
    } catch { if (mounted.current) setClipboardMessage('clipboardUnavailable'); }
    finally { if (mounted.current) setClipboardReading(false); }
  }
  function pick(list: FileList | null) {
    if (!list?.length) return;
    try { stage(selectFiles(list)); } catch { setLocalError(true); }
  }
  function chooseNative(kind: 'files' | 'folder') {
    void pickNativeSources(kind, androidBridge?.storage).then((tree) => { if (tree) { stage(tree); } }).catch(() => setLocalError(true));
  }
  async function forward(entry: TransferHistoryEntry) {
    if (busy) return;
    const item = await forwardHistory(entry, nativeAndroid ? androidBridge?.storage ?? LanternStorage : undefined);
    if (!mounted.current) { if (item.kind === 'file') await item.tree.close(); return; }
    setSelectedPeer('');
    if (item.kind === 'text') { closeSelection(); setTextDraft(item.text); setTextComposer(true); setTextError(false); }
    else { stage(item.tree); setTextComposer(false); }
    setLocalError(false);
  }
  function closeSelection() { const old = selectionRef.current; selectionRef.current = null; setSelection(null); if (old) void old.close().catch(() => undefined); }
  function target(device: Device) {
    if (multi || !selection) return;
    const tree = selection;
    selectionRef.current = null; setSelection(null);
    void androidBridge?.ui.haptic().catch(() => undefined);
    void runtime.send(tree, device);
  }
  backHandler.current = () => {
    if (backStack.current.dismissOverlay()) return;
    if (multi) { setMulti(false); setSelectedPeers([]); }
    else if (selection) closeSelection();
    else if (textDraft) setTextDraft('');
    else if (state.problem) runtime.dismiss();
    else if (busy || state.queue?.length) setTransferGuard(true);
  };
  useEffect(() => {
    const submit = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key !== 'Enter' || state.status !== 'online') return;
      if (multi) { event.preventDefault(); return; }
      const peer = state.devices.find((device) => device.id === selectedPeer) ?? (state.devices.length === 1 ? state.devices[0] : undefined);
      if (!peer || state.incoming || settings || pairing || state.pairRequest || phoneJoin) return;
      if (textComposer && textDraft.trim() && textBytes <= MAX_TEXT_BYTES) { event.preventDefault(); setTextComposer(false); setTextDraft(''); void runtime.sendText?.(textDraft, peer); }
      else if (selection) { event.preventDefault(); target(peer); }
    };
    document.addEventListener('keydown', submit);
    return () => document.removeEventListener('keydown', submit);
  });
  useEffect(() => {
    if (nativeAndroid) return;
    const listener = (event: KeyboardEvent) => {
      const action = desktopShortcut(event); if (!action) return;
      event.preventDefault();
      if (action === 'files') files.current?.click();
      else if (action === 'folders') folders.current?.click();
      else if (action === 'text') setTextComposer(true);
      else if (action === 'history') setHistoryOpen((value) => !value);
      else setSettings((value) => !value);
    };
    document.addEventListener('keydown', listener); return () => document.removeEventListener('keydown', listener);
  }, [nativeAndroid]);
  const togglePeer = (id: string) => setSelectedPeers((ids) => ids.includes(id) ? ids.filter((value) => value !== id) : ids.length < 4 ? [...ids, id] : ids);
  const enterGroup = (id: string) => { setMulti(true); setSelectedPeers((ids) => ids.includes(id) || ids.length >= 4 ? ids : [...ids, id]); };
  const multiControls = <>{multi && <p className='muted settings-empty'>{t.groupPeerLimit}</p>}{multi ? <div className='staging-actions'><button className='quiet-button' onClick={() => { setMulti(false); setSelectedPeers([]); }}>{t.cancel}</button><button className='primary-button' disabled={state.status !== 'online' || !selectedPeers.some((id) => state.devices.some((peer) => peer.id === id)) || (textComposer ? !textDraft.trim() || textBytes > MAX_TEXT_BYTES : !selection)} onClick={() => {
    const peers = state.devices.filter((peer) => selectedPeers.includes(peer.id));
    if (textComposer) { runtime.sendTextMany?.(textDraft, peers); setTextDraft(''); setTextComposer(false); }
    else if (selection) { runtime.sendMany?.(selection, peers); selectionRef.current = null; setSelection(null); }
    setMulti(false); setSelectedPeers([]);
  }}>{language === 'ar' ? `إرسال إلى ${selectedPeers.filter((id) => state.devices.some((peer) => peer.id === id)).length} أجهزة` : `Send to ${selectedPeers.filter((id) => state.devices.some((peer) => peer.id === id)).length} devices`}</button></div> : state.devices.length >= 2 && <p className='muted settings-empty'>{language === 'ar' ? 'اضغط مطوّلاً على جهاز للنقل الجماعي' : 'Long-press a device for group send'}</p>}</>;
  const peerTargets = <PeerTargets peers={state.devices} selected={selectedPeers} multi={multi} disabled={state.status !== 'online' || (textComposer && (!textDraft.trim() || textBytes > MAX_TEXT_BYTES))} focus={setSelectedPeer} group={enterGroup} tap={(device) => {
    if (multi) { togglePeer(device.id); return; }
    if (textComposer) { const text = textDraft; setTextComposer(false); setTextDraft(''); void runtime.sendText?.(text, device); }
    else target(device);
  }} />;
  const clipboardPeer = clipboardStaged ? state.devices.find((peer) => peer.id === selectedPeer) : undefined;
  const clipboardSendBar = clipboardPeer && <div className='clipboard-send-bar'><button className='primary-button' disabled={state.status !== 'online' || busy} onClick={() => { setClipboardStaged(false); if (textComposer) { const text = textDraft; setTextComposer(false); setTextDraft(''); void runtime.sendText?.(text, clipboardPeer); } else target(clipboardPeer); }}>{t.sendToDevice.replace('{name}', clipboardPeer.name)}</button></div>;
  const incoming = state.incoming;
  return <SheetStack.Provider value={backStack.current}><DesktopLifecycle state={state} language={language} /><AutoAcceptedNotice state={state} language={language} /><ClipboardNotice state={state} language={language} /><MotionConfig reducedMotion='user'><div className='app-shell'>
    <header className='site-header'><a tabIndex={-1} className='wordmark' href='/' aria-label='LanShare'><span className='logo-mark'><Radio size={23} /></span>LanShare<span className='brand-dot'>.</span></a><div className='header-actions'><button className='language-button' onClick={() => setLanguage(language === 'en' ? 'ar' : 'en')}><Globe size={16} /><span>{t.language}</span></button><span className='header-divider' /><button className='icon-button' aria-label={t.settings} title={t.settings} onClick={() => setSettings(true)}><Settings2 size={19} /></button><button className='icon-button' aria-label={t.theme} onClick={() => { const next = dark ? 'light' : 'dark'; setTheme(next); savePreference('theme', next); }}>{dark ? <Sun size={19} /> : <Moon size={19} />}</button></div></header>
    <main>
      <AnimatePresence>{(state.problem || localError || textError) && <motion.div className='notice' role='alert' initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}><span>{textError ? t.textLimit : localError ? t.countLimit : t[state.problem!]}</span><button className='icon-button' aria-label={t.dismiss} onClick={() => { runtime.dismiss(); setLocalError(false); setTextError(false); }}><X size={18} /></button></motion.div>}</AnimatePresence>
      <AnimatedPresence open={!!clipboardMessage}><div className='completion-toast' role='status'>{clipboardMessage ? t[clipboardMessage] : ''}</div></AnimatedPresence>
      {receive.session && <button className='network-pill active-share-pill' onClick={() => { setQrTab('receive'); setGuestOpen(true); }}><span className='live-dot' />{t.activeReceive}</button>}
      {receive.offers.filter((offer) => ['approved', 'uploading', 'completed', 'failed'].includes(offer.state)).map((offer) => {
        const percent = offer.state === 'completed' ? 100 : offer.totalBytes ? Math.floor(offer.receivedBytes / offer.totalBytes * 100) : 0;
        const label = offer.state === 'completed' ? t.receiveCompleted : offer.state === 'failed' ? t.failed : t.receiveUploading;
        return <section key={offer.offerId} className='transfer-panel' aria-label={label}><h3 dir='auto'>{offer.senderLabel || t.guestBrowser}</h3><p role='status'>{label} · {t.receiveFileCount.replace('{count}', String(offer.files.length))} · {formatBytes(offer.receivedBytes)}</p><div className='progress-track' role='progressbar' aria-label={t.receiveUploading} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><div style={{ transform: `scaleX(${percent / 100})` }} /></div></section>;
      })}
      {guestDrop && <button className='network-pill active-share-pill' onClick={() => { setQrTab('send'); setGuestOpen(true); }}><span className='live-dot' />{language === 'ar' ? 'رابط مباشر نشط' : 'Active Share Link'}</button>}
      <section className='hero'><span className='network-pill'><span className={state.status === 'online' ? 'live-dot' : 'status-dot'} />{state.discovering ? t.scanningLan : state.status === 'online' && state.connectionRoute ? state.hostingOffline ? t.hostingOffline : state.connectionRoute === 'lan' ? t.lanLocal : t.cloudSignaling : t[state.status]}</span>{(state.status !== 'online' || state.hostingOffline) && <button className='quiet-button' disabled={state.discovering || busy} onClick={() => runtime.rescanLan?.()}>{state.discovering ? t.scanningLan : t.rescanLan}</button>}<h1>{t.nearby}</h1><p className='hero-intro'>{t.intro}</p><p className='hero-description'>{t.description}</p>
        <div className={`radar ${state.status === 'online' ? 'radar-online' : ''}`} aria-hidden='true'><i /><i /><i /><div className='radar-orbit orbit-one'><Smartphone size={19} /></div><div className='radar-orbit orbit-two'><Laptop size={21} /></div><div className='radar-center'><Radio size={43} strokeWidth={1.2} /></div><span className='radar-spark' /></div>
        <div className='send-controls'><button className='primary-button' onClick={() => nativeAndroid ? chooseNative('files') : files.current?.click()}><ArrowUpRight size={21} />{t.send}</button><button className='folder-button' aria-label={t.folders} title={t.folders} onClick={() => nativeAndroid ? chooseNative('folder') : folders.current?.click()}><Folder size={21} /></button></div><p className='drop-caption'>{t.drop}</p><div className='hero-secondary-actions'>{receive.capable && <button className='secondary-button' onClick={() => { setQrTab('send'); setGuestOpen(true); }}>{t.qrTransfer}</button>}<button className='secondary-button' disabled={clipboardReading} onClick={() => { void sendClipboard(); }}>{clipboardReading && <LoaderCircle className='spin' size={15} />}{t.sendClipboard}</button><button className='secondary-button' onClick={() => setTextComposer(true)}>{t.sendText}</button>{lanUrls.length > 0 && <button className='secondary-button' onClick={() => setPhoneJoin(true)}><Smartphone size={17} />{t.openPhone}</button>}<button className='secondary-button' onClick={() => setPairing(true)}><Radio size={17} />{t.pairDevice}</button><button className='secondary-button' onClick={() => setSettings(true)}><Settings2 size={17} />{t.settings}</button></div>
        {isNativeAndroid() && state.status !== 'online' && <button className='secondary-button' disabled={busy || state.hostingOffline} onClick={() => runtime.hostOfflineRoom?.()}><Wifi size={17} />{t.hostOfflineRoom}</button>}
        <input ref={files} className='sr-only' tabIndex={-1} type='file' multiple aria-label={t.browse} data-testid='files-input' onChange={(event) => { pick(event.currentTarget.files); event.currentTarget.value = ''; }} /><input ref={folders} className='sr-only' tabIndex={-1} type='file' multiple aria-label={t.folders} onChange={(event) => { pick(event.currentTarget.files); event.currentTarget.value = ''; }} />
      </section>
      {!!state.queue?.length && <section className='transfer-panel' aria-label={t.queue}><div className='section-heading'><h2>{t.queue}</h2><button className='quiet-button' onClick={() => runtime.clearQueue?.()}>{t.clearQueue}</button></div><ul>{[...(state.queueOutcomes ?? []), ...(state.queue ?? []).map((job) => ({ ...job, status: 'queued' as const, retryId: undefined }))].map((job) => <li className='device-card' key={job.id}><div className='queue-copy min-w-0'><bdi className='queue-peer truncate'>{job.peer.name}</bdi><div className='queue-label'><bdi dir='ltr' className='bidi-isolate min-w-0 truncate'>{job.name}</bdi>{' '}<small role='status' className={`status-badge shrink-0 status-${job.status}`}>{({ queued: t.queueQueued, active: t.queueActive, complete: t.queueComplete, cancelled: t.queueCancelled, failed: t.queueFailed })[job.status]}</small></div></div>{['queued', 'active'].includes(job.status) && <button className='icon-button ms-auto' aria-label={`${t.cancel} ${job.peer.name}`} onClick={() => runtime.removeQueued?.(job.id)}>×</button>}{job.status === 'failed' && job.retryId && <button className='quiet-button' onClick={() => { if (job.retryId) void runtime.retry?.(job.retryId); }}>{t.retry}</button>}</li>)}</ul></section>}
      {state.transfers?.map((transfer) => <Transfer key={transfer.id} transfer={transfer} t={t} language={language} cancel={() => runtime.cancel(transfer.id)} pause={() => runtime.pause?.(transfer.id)} resume={() => { void runtime.resume?.(transfer.id); }} retry={() => { void runtime.retry?.(transfer.id); }} />)}
      {state.active && !state.transfers?.some((transfer) => transfer.id === state.active?.id) && <Transfer transfer={state.active} t={t} language={language} cancel={() => runtime.cancel()} pause={() => runtime.pause?.()} resume={() => { void runtime.resume?.(); }} discard={() => { void runtime.discard?.(); }} retry={() => { if (state.active) void runtime.retry?.(state.active.id); }} />}
      <section className='devices-section'><div className='section-heading'><h2>{t.devices}<span className='count-badge'>{state.devices.length}</span></h2><span className='scanning-indicator'><Wifi size={14} />{t[state.status]}</span></div>
        <AnimatePresence mode='popLayout'>{state.devices.length ? <motion.div className='device-grid' initial={{ opacity: 0 }} animate={{ opacity: 1 }}>{state.devices.map((device) => <motion.div key={device.id} layout initial={{ y: 8, opacity: 0 }} animate={{ y: 0, opacity: 1 }}><DeviceCard device={device} t={t} /></motion.div>)}</motion.div> : <motion.div className='empty-devices' initial={{ opacity: 0 }} animate={{ opacity: 1 }}><span className='empty-icon'><Radio size={24} strokeWidth={1.4} /></span><strong>{t.empty}</strong><p>{t.emptyHint}</p></motion.div>}</AnimatePresence>
        <div className='self-device'><DeviceIcon type={state.profile.type} size={20} /><div><span>{t.thisDevice}</span><strong dir='auto'>{state.profile.name}</strong></div><button className='icon-button ms-auto' aria-label={t.rename} onClick={() => { setDraft(state.profile.name); setRenaming(true); }}><Pencil size={16} /></button></div>
      </section>
      <p className='lan-savings' dir='auto'>{formatLanSavings(state.lanBytesSaved ?? '0', language)}</p>
      <HistorySection history={state.history} runtime={runtime} t={t} language={language} adapter={platformAdapter} android={nativeAndroid} busy={busy} onForward={forward} />
      <div className='trust-row'><span><ShieldCheck size={15} />{t.private}</span><span><Wifi size={15} />{t.direct}</span><span><Check size={15} />{t.encrypted}</span></div>
    </main><footer><span className='footer-mark'>LanShare.</span><span>{t.footer}</span><span className='footer-hint'>{t.hint}</span></footer>
    {textComposer && !incoming && <Sheet title={t.sendText} onClose={() => setTextComposer(false)}><label className='input-label' htmlFor='text-drop'>{t.textHint}</label><textarea autoFocus id='text-drop' className='payload-input text-composer' dir='auto' value={textDraft} maxLength={MAX_TEXT_BYTES} onChange={(event) => setTextDraft(event.target.value)} aria-describedby='text-budget' /><p id='text-budget' className='muted text-budget bidi-isolate' dir='ltr' role='status'>{textBytes > MAX_TEXT_BYTES ? t.textLimit : `${textBytes.toLocaleString()} / 65,536 B`}</p><h2 className='settings-subtitle'>{t.choose}</h2>{clipboardSendBar}{multiControls}{peerTargets}{!state.devices.length && <p className='muted settings-empty'>{t.emptyHint}</p>}</Sheet>}
    {guestOpen && <Sheet title={receive.capable || receive.session ? t.qrTransfer : language === 'ar' ? 'مشاركة برابط مباشر' : 'Share via Direct Link'} onClose={() => setGuestOpen(false)}>
      <div className='panel-tabs' role='tablist' aria-label={t.qrTransfer}>
        <button role='tab' id='qr-send-tab' aria-controls='qr-panel' aria-selected={qrTab === 'send'} onClick={() => setQrTab('send')}>{t.sendQr}</button>
        {(receive.capable || receive.session) && <button role='tab' id='qr-receive-tab' aria-controls='qr-panel' aria-selected={qrTab === 'receive'} onClick={() => { setQrTab('receive'); void receive.start(); }}>{t.receiveQr}</button>}
      </div>
      <div id='qr-panel' role='tabpanel' aria-labelledby={qrTab === 'receive' ? 'qr-receive-tab' : 'qr-send-tab'}>
        {qrTab === 'send' ? guestDrop ? <GuestDropSheet embedded session={guestDrop} language={language} t={t} onClose={(clear) => { setGuestOpen(false); if (clear) { guestRef.current = null; setGuestDrop(null); } }} /> : <div className='pair-display'><p className='muted'>{t.receiveSendHint}</p><button className='primary-button' onClick={() => { setGuestOpen(false); if (nativeAndroid) chooseNative('files'); else files.current?.click(); }}>{t.receiveChoose}</button></div> : <div className='pair-display'>
          <p className='muted'>{t.receiveHint}</p>
          {receive.session ? <><QrDisplay payload={receive.session.url} label={t.receiveQr} /><p className='receive-url bidi-isolate' dir='ltr'>{receive.session.url}</p><CopyButton value={receive.session.url} t={t} label={t.copyReceiveLink} /><p role='status'>{t.receiveReady} · {receive.seconds} {t.receiveSeconds}</p><button className='secondary-button' disabled={receive.busy} onClick={() => { void receive.stop(); }}>{t.stopReceiving}</button></> : <button className='primary-button' disabled={receive.busy || !receive.capable} onClick={() => { void receive.start(); }}>{t.startReceiving}</button>}
          {receive.error && <p role='alert'>{t.receiveFailed}</p>}
        </div>}
      </div>
    </Sheet>}
    {guestOffer && <Sheet title={t.guestApproval} onClose={() => { void receive.decide(guestOffer.offerId, false); }}>
      <div className='incoming-sender'><h2 dir='auto'>{guestOffer.senderLabel || t.guestBrowser}</h2></div><p className='selection-summary'>{t.receiveFileCount.replace('{count}', String(guestOffer.files.length))}<strong dir='ltr'>{formatBytes(guestOffer.totalBytes)}</strong></p>
      <ul className='file-preview'>{guestOffer.files.map((file, index) => <li key={index}><bdi dir='ltr'>{file.name}</bdi><small>{formatBytes(file.size)}</small></li>)}</ul>
      {guestOffer.insufficientStorage && <p role='alert'>{t.receiveNoSpace}</p>}{receive.error && <p role='alert'>{t.receiveFailed}</p>}
      <div className='consent-actions'><button autoFocus className='secondary-button' disabled={receive.busy} onClick={() => { void receive.decide(guestOffer.offerId, false); }}>{t.receiveDecline}</button><button className='primary-button' disabled={receive.busy || guestOffer.insufficientStorage} onClick={() => { void receive.decide(guestOffer.offerId, true); }}>{t.receiveAccept}</button></div>
    </Sheet>}
    {phoneJoin && lanUrls.length > 0 && <PhoneJoinSheet urls={lanUrls} t={t} onClose={() => setPhoneJoin(false)} />}
    {selection && !guestOpen && !textComposer && !incoming && <Sheet staging title={t.choose} onClose={closeSelection}><p className='muted sheet-description'>{t.chooseHint}</p>{clipboardSendBar}<StagingPreview tree={selection} language={language} remove={(path) => { const next = removeStaged(selection, path); selectionRef.current = next; setSelection(next); }} />{state.connectionMode !== 'cloud' && state.connectionRoute === 'lan' && selection.manifest.fileCount === 1 && <div className='staging-actions'><button className='secondary-button' disabled={creatingDrop || !!guestDrop} onClick={() => { setCreatingDrop(true); setDropError(false); void createGuestDrop(selection, nativeAndroid, state.serverUrl).then(async (session) => { if (!mounted.current) { await session.stop(); return; } const sharedTree = selection; const sharing: DropSession = { ...session, stop: async () => { await session.stop(); await sharedTree.close(); } }; guestRef.current = sharing; setGuestDrop(sharing); setGuestOpen(true); setMulti(false); setSelectedPeers([]); if (selectionRef.current === sharedTree) { selectionRef.current = null; setSelection(null); } }).catch(() => setDropError(true)).finally(() => setCreatingDrop(false)); }}>{language === 'ar' ? 'مشاركة برابط مباشر' : 'Share via Direct Link'}</button>{dropError && <p role='alert'>{language === 'ar' ? 'تعذر إنشاء الرابط' : 'Could not create link'}</p>}</div>}<div className='staging-actions'><button className='secondary-button' onClick={() => nativeAndroid ? chooseNative('files') : files.current?.click()}>{t.addMore}</button><button className='quiet-button' onClick={() => nativeAndroid ? chooseNative('folder') : folders.current?.click()}>{t.folders}</button><button className='quiet-button' onClick={closeSelection}>{t.clearStaged}</button></div>{multiControls}{peerTargets}{!state.devices.length && <div className='sheet-empty'><LoaderCircle className='spin' size={22} /><p>{t.emptyHint}</p></div>}</Sheet>}
    {pairing && !state.pairRequest && <PairingSheet state={state} runtime={runtime} t={t} now={now} onClose={() => { runtime.cancelPair(); setPairing(false); }} />}
    {state.pairRequest && <PairRequestSheet request={state.pairRequest} runtime={runtime} t={t} now={now} />}
    {historyOpen && <Sheet title={t.recentTransfers} onClose={() => setHistoryOpen(false)}><HistorySection history={state.history} runtime={runtime} t={t} language={language} adapter={platformAdapter} android={nativeAndroid} busy={busy} onForward={forward} /></Sheet>}
    {settings && <SettingsSheet android={nativeAndroid} state={state} runtime={runtime} t={t} onClose={() => setSettings(false)} />}
    <AnimatedPresence open={!!incoming}>{incoming && <IncomingConsent key={incoming.offer.transferId} incoming={incoming} runtime={runtime} t={t} now={now} />}</AnimatedPresence>
    {renaming && !selection && !incoming && <Sheet title={t.rename} onClose={() => setRenaming(false)}><form onSubmit={(event) => { event.preventDefault(); runtime.rename(draft); setRenaming(false); }}><label className='input-label' htmlFor='device-name'>{t.thisDevice}</label><input autoFocus id='device-name' className='name-input' value={draft} maxLength={48} required onChange={(event) => setDraft(event.target.value)} /><button className='primary-button w-full' type='submit'>{t.save}</button></form></Sheet>}
    {transferGuard && <Sheet title={language === 'ar' ? 'يوجد نقل قيد التنفيذ' : 'Transfer in progress'} onClose={() => setTransferGuard(false)}><p className='sheet-description'>{language === 'ar' ? 'أبقِ التطبيق مفتوحًا حتى ينتهي النقل. يمكنك استخدام زر الشاشة الرئيسية للمتابعة في الخلفية.' : 'Keep LanShare open until the transfer finishes. Use Home to continue in the background.'}</p><button autoFocus className='primary-button' onClick={() => setTransferGuard(false)}>{language === 'ar' ? 'متابعة النقل' : 'Keep transferring'}</button></Sheet>}
    {createPortal(<AnimatePresence>{dragging && <motion.div className='drop-overlay' role='status' initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}><div><ArrowUpRight size={48} /><h2>{t.dropTitle}</h2><p>{t.dropHint}</p></div></motion.div>}</AnimatePresence>, backStack.current.dropTarget)}
  </div></MotionConfig></SheetStack.Provider>;
}
