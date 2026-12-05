import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AnimatePresence, motion, MotionConfig } from 'framer-motion';
import { ArrowUpRight, Check, File as FileIcon, Folder, Globe, Laptop, LoaderCircle, Monitor, Moon, Pencil, Radio, Settings2, ShieldCheck, Smartphone, Sun, Tablet, Wifi, X } from 'lucide-react';
import type { Device } from '@lantern/client-sdk';
import type { SourceTree } from '@lantern/transfer-core';
import type { ClientModel, ClientSnapshot, PlatformAdapter, TransferHistoryEntry, TransferView } from './runtime';
import { formatBytes, formatEta, readPreference, savePreference, words, type Language } from './preferences';
import { droppedFiles, selectFiles } from './sources';
import { currentPlatform } from './platform';
import { nativeAndroid as isNativeAndroid } from './server-url';
import { pickNativeSources } from './android-storage';
import { watchForSharedFiles, type AndroidClientBridge } from './android-shares';

type Text = typeof words[Language];
export function DeviceIcon({ type, size = 26 }: { type: Device['type']; size?: number }) {
  const Icon = type === 'phone' ? Smartphone : type === 'tablet' ? Tablet : type === 'laptop' ? Laptop : Monitor;
  return <Icon size={size} strokeWidth={1.5} aria-hidden='true' />;
}
function Sheet({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => { const dialog = ref.current; dialog?.showModal(); return () => { if (dialog?.open) dialog.close(); }; }, []);
  return <dialog ref={ref} aria-labelledby={id} onClose={onClose}>
    <motion.div initial={{ y: 22, opacity: 0 }} animate={{ y: 0, opacity: 1 }} transition={{ duration: 0.22 }} className='sheet-content'>
      <div className='sheet-grip' /><div className='flex items-center gap-4'><h1 id={id} className='sheet-title'>{title}</h1><button className='icon-button ms-auto' onClick={() => ref.current?.close()} aria-label={words[document.documentElement.lang === 'ar' ? 'ar' : 'en'].close}><X size={20} /></button></div>
      {children}
    </motion.div>
  </dialog>;
}
function DeviceCard({ device, onClick, t, disabled = false }: { device: Device; onClick?: () => void; t: Text; disabled?: boolean }) {
  const content = <><span className='device-symbol'><DeviceIcon type={device.type} /></span><span className='device-copy'><strong dir='auto'>{device.name}</strong><span className='device-meta'><span className='os-badge'>{device.os}</span><span className='live-dot' />{t.online}</span></span>{onClick && <ArrowUpRight size={18} className='device-arrow' aria-hidden='true' />}</>;
  return onClick ? <button className='device-card' onClick={onClick} disabled={disabled}>{content}</button> : <div className='device-card'>{content}</div>;
}
function Transfer({ transfer, t, language, cancel }: { transfer: TransferView; t: Text; language: Language; cancel: () => void }) {
  const p = transfer.progress;
  const done = transfer.state === 'complete';
  const failed = ['failed', 'interrupted', 'partial-failure', 'cancelled', 'declined'].includes(transfer.state);
  const completed = done ? 100 : Math.floor(p?.completedPercent ?? 0);
  const remaining = 100 - completed;
  const status = done ? t.complete : transfer.state === 'connecting' ? t.preparing : transfer.state === 'awaiting-consent' ? t.waiting : failed ? transfer.state === 'cancelled' ? t.cancelled : transfer.state === 'declined' ? t.declined : t.failed : transfer.direction === 'send' ? t.sending : t.receiving;
  return <motion.section className={`transfer-panel ${failed ? 'transfer-error' : ''}`} initial={{ y: 15, opacity: 0 }} animate={{ y: 0, opacity: 1 }} aria-label={status}>
    <div className='flex items-center gap-3'><span className='transfer-icon'>{done ? <Check size={24} /> : <DeviceIcon type={transfer.peer.type} />}</span><div><p className='eyebrow'>{status}</p><h3 dir='auto'>{transfer.peer.name}</h3></div>{!done && !failed && <button className='quiet-button ms-auto' onClick={cancel}>{t.cancel}</button>}</div>
    <div className='progress-heading'><strong dir='ltr'>{formatBytes(done ? p?.totalBytes ?? 0n : p?.bytesTransferred ?? 0n)} <span>/ {formatBytes(p?.totalBytes ?? 0n)}</span></strong><span>{completed}%</span></div>
    <div className='progress-track' role='progressbar' aria-valuemin={0} aria-valuemax={100} aria-valuenow={completed} aria-label={t.completed}><motion.div animate={{ width: `${completed}%` }} transition={{ duration: 0.25, ease: 'linear' }} /></div>
    <p className='percentages'>{language === 'ar' ? `${t.completed} ${completed}% · ${t.remaining} ${remaining}%` : `${completed}% ${t.completed} · ${remaining}% ${t.remaining}`}</p>
    <div className='transfer-metrics'><div><span>{t.speed}</span><strong dir='ltr'>{((p?.speedBytesPerSec ?? 0) / 1_000_000).toFixed(2)} MB/s</strong></div><div><span>{t.eta}</span><strong dir='ltr'>{done ? '0s' : formatEta(p?.etaSeconds ?? null)}</strong></div></div>
    {p && <div className='current-file'><FileIcon size={15} /><span dir='auto'>{p.currentFileName}</span><small>{t.file} {Math.min(p.currentFileIndex + 1, p.totalFiles)} {t.of} {p.totalFiles}</small></div>}
    {done && <div className='verified'><ShieldCheck size={17} />{t.verified}</div>}
    {done && transfer.direction === 'receive' && <><p className='muted text-sm'>{transfer.downloadUrl ? t.browserSaved : t.diskSaved}</p>{transfer.downloadUrl && <a className='primary-button export-button' href={transfer.downloadUrl} download='Lantern.zip'>{t.download}</a>}</>}
  </motion.section>;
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
        <strong className='pair-code' dir='ltr'>{state.pairTicket.code}</strong>
        <p className='expiry'>{t.pairExpires} <bdi>{remaining}s</bdi></p>
        <QrDisplay payload={state.pairTicket.qrPayload} label={t.qrCode} />
      </> : <><p className='muted'>{state.pairMessage === 'pairExpired' ? t.pairExpired : t.pairInstructions}</p>
        <button className='primary-button' onClick={() => runtime.createPair()}>{t.generateCode}</button></>}
    </div> : <form className='join-form' onSubmit={(event) => { event.preventDefault(); runtime.joinPairCode(code); }}>
      <label className='input-label' htmlFor='pair-code'>{t.pairCodeLabel}</label>
      <input autoComplete='one-time-code' inputMode='numeric' pattern='[0-9]{4}' maxLength={4} id='pair-code' className='pair-input' dir='ltr' value={code} onChange={(event) => setCode(event.target.value.replace(/[^0-9]/gu, '').slice(0, 4))} />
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

function SettingsSheet({ state, runtime, t, onClose }: { state: ClientSnapshot; runtime: ClientModel; t: Text; onClose: () => void }) {
  const [serverUrl, setServerUrl] = useState(state.serverOverride ?? '');
  const transferBusy = !!state.active && !['complete', 'declined', 'cancelled', 'interrupted', 'partial-failure', 'failed'].includes(state.active.state);
  const [serverUrlStatus, setServerUrlStatus] = useState('');
  return <Sheet title={t.settings} onClose={onClose}>
    <label className='input-label' htmlFor='connection-mode'>{t.connectionMode}</label>
    <select id='connection-mode' className='name-input' value={state.connectionMode ?? 'auto'} disabled={transferBusy} onChange={(event) => runtime.setConnectionMode?.(event.target.value as 'auto' | 'lan' | 'cloud')}>
      <option value='auto'>{t.modeAuto}</option><option value='lan'>{t.modeLan}</option><option value='cloud'>{t.modeCloud}</option>
    </select>
    <p className='muted settings-empty'>{t.connectionModeHint}</p>
    {state.connectionMode !== 'cloud' && <button className='secondary-button' disabled={transferBusy || state.discovering} onClick={() => runtime.rescanLan?.()}>{state.discovering ? t.scanningLan : t.rescanLan}</button>}
    {isNativeAndroid() && <button className='secondary-button' disabled={transferBusy || state.hostingOffline} onClick={() => runtime.hostOfflineRoom?.()}><Wifi size={17} />{t.hostOfflineRoom}</button>}
    {state.status === 'online' && state.connectionRoute && <p className='pair-notice' role='status'>{state.hostingOffline ? t.hostingOffline : state.connectionRoute === 'lan' ? t.lanLocal : t.cloudSignaling}</p>}
    <h2 className='settings-subtitle'>{t.serverUrl}</h2>
    <p className='muted settings-empty'>{t.serverUrlHint}</p>
    <label className='input-label' htmlFor='server-url'>{t.serverUrl}</label>
    <input id='server-url' className='name-input' type='url' dir='ltr' autoCapitalize='none' spellCheck={false} value={serverUrl} onChange={(event) => setServerUrl(event.target.value)} />
    <button className='secondary-button' disabled={transferBusy} onClick={() => {
      const saved = runtime.setServerUrl(serverUrl);
      setServerUrlStatus(saved ? t.serverUrlSaved : t.invalidServerUrl);
      if (saved) setServerUrl(runtime.getSnapshot().serverOverride ?? '');
    }}>{t.saveServerUrl}</button>
    {serverUrlStatus && <p className='pair-notice' role='status'>{serverUrlStatus}</p>}
    <h2 className='settings-subtitle'>{t.visibility}</h2>
    <label className='visibility-toggle'><span><strong>{t.visibility}</strong><small>{state.visibility === 'trusted' ? t.trustedOnly : t.everyone}</small></span><input type='checkbox' role='switch' aria-label={t.trustedOnly} checked={state.visibility === 'trusted'} onChange={(event) => runtime.setVisibility(event.target.checked ? 'trusted' : 'network')} /></label>
    <h2 className='settings-subtitle'>{t.trustedDevices}</h2>
    {!state.trustedPeers.length ? <p className='muted settings-empty'>{t.noTrustedDevices}</p> : <ul className='trusted-list'>{state.trustedPeers.map((item) => <li key={item.token}><span className='device-symbol'><DeviceIcon type={item.peer.type} size={20} /></span><span className='trusted-copy'><strong dir='auto'>{item.peer.name}</strong><small>{item.peer.os}</small></span><button className='quiet-button' onClick={() => runtime.forgetTrusted(item.token)}>{t.revoke}</button></li>)}</ul>}
  </Sheet>;
}
function HistorySection({ history, runtime, t, language, adapter }: { history: readonly TransferHistoryEntry[]; runtime: ClientModel; t: Text; language: Language; adapter?: PlatformAdapter | undefined }) {
  const statusText: Record<TransferHistoryEntry['status'], string> = { complete: t.statusComplete, cancelled: t.statusCancelled, declined: t.statusDeclined, interrupted: t.statusInterrupted, 'partial-failure': t.statusFailed, failed: t.statusFailed };
  return <section className='history-section'>
    <div className='section-heading'><h2>{t.recentTransfers}<span className='count-badge'>{history.length}</span></h2>{history.length > 0 && <button className='quiet-button' onClick={() => runtime.clearHistory()}>{t.clearHistory}</button>}</div>
    {!history.length ? <p className='history-empty'>{t.noHistory}</p> : <div className='history-list'>{history.slice(0, 8).map((entry) => <article className='history-item' key={entry.id}>
      <div className='history-top'><span className={'status-badge status-' + entry.status}>{statusText[entry.status]}</span><time dateTime={new Date(entry.timestamp).toISOString()}>{new Intl.DateTimeFormat(language === 'ar' ? 'ar' : 'en', { dateStyle: 'medium', timeStyle: 'short' }).format(entry.timestamp)}</time></div>
      <strong className='history-name' dir='auto'>{entry.primaryName || entry.peerName}</strong>
      <p className='history-meta'><bdi>{entry.direction === 'send' ? t.sent : t.received}</bdi> · <bdi>{entry.peerName}</bdi> · {entry.fileCount} {t.transferCount} · {entry.folderCount} {t.folderCount} · <bdi dir='ltr'>{formatBytes(BigInt(entry.totalBytes))}</bdi></p>
      {entry.verified && <span className='verified history-verified'><ShieldCheck size={15} />{t.verifiedBadge}</span>}
      {entry.publishedUri && (adapter?.openFile || adapter?.showInFolder) && <div className='history-actions'>{adapter.openFile && <button className='quiet-button' onClick={() => void adapter.openFile?.(entry)}>{t.openFile}</button>}{adapter.showInFolder && <button className='quiet-button' onClick={() => void adapter.showInFolder?.(entry)}>{t.showInFolder}</button>}</div>}
    </article>)}</div>}
  </section>;
}
export function App({ runtime, platformAdapter, androidBridge }: { runtime: ClientModel; platformAdapter?: PlatformAdapter; androidBridge?: AndroidClientBridge }) {
  const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot);
  const [language, setLanguage] = useState<Language>(() => readPreference('language') === 'ar' ? 'ar' : 'en');
  const [theme, setTheme] = useState(() => readPreference('theme') || 'system');
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const [selection, setSelection] = useState<SourceTree | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(state.profile.name);
  const [dragging, setDragging] = useState(false);
  const [localError, setLocalError] = useState(false);
  const [accepting, setAccepting] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [pairing, setPairing] = useState(false);
  const [settings, setSettings] = useState(false);
  const files = useRef<HTMLInputElement>(null);
  const folders = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const backHandler = useRef<() => void>(() => {});
  const incomingHaptic = useRef('');
  const verifiedHaptics = useRef(new Set<string>());
  const t = words[language];
  const nativeAndroid = currentPlatform() === 'android' || !!androidBridge;
  const dark = theme === 'dark' || theme === 'system' && systemDark;
  const busy = !!state.active && !['complete', 'declined', 'cancelled', 'interrupted', 'partial-failure', 'failed'].includes(state.active.state);
  useEffect(() => { runtime.start(); return () => runtime.stop(); }, [runtime]);
  useEffect(() => { document.documentElement.lang = language; document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr'; savePreference('language', language); }, [language]);
  useEffect(() => { document.documentElement.dataset['theme'] = dark ? 'dark' : 'light'; }, [dark]);
  useEffect(() => { const media = window.matchMedia('(prefers-color-scheme: dark)'); const update = () => setSystemDark(media.matches); media.addEventListener('change', update); return () => media.removeEventListener('change', update); }, []);
  useEffect(() => { folders.current?.setAttribute('webkitdirectory', ''); }, []);
  useEffect(() => { if (!state.incoming && !state.pairTicket && !state.pairPending && !state.pairRequest) return; setNow(Date.now()); const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [state.incoming, state.pairTicket, state.pairPending, state.pairRequest]);
  useEffect(() => {
    if (!androidBridge) return;
    return watchForSharedFiles(androidBridge, (tree) => {
      setSelection((previous) => { if (previous) void previous.close(); return tree; });
      setLocalError(false);
    }, () => setLocalError(true));
  }, [androidBridge]);
  const backHandlerEnabled = !!(selection || renaming || settings || pairing || state.pairRequest || state.incoming || state.problem);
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
    if (!androidBridge || !incomingId || incomingHaptic.current === incomingId) return;
    incomingHaptic.current = incomingId;
    void androidBridge.ui.haptic().catch(() => undefined);
  }, [androidBridge, state.incoming]);
  useEffect(() => {
    const active = state.active;
    if (!androidBridge || active?.state !== 'complete' || !active.verified || verifiedHaptics.current.has(active.id)) return;
    verifiedHaptics.current.add(active.id);
    void androidBridge.ui.haptic().catch(() => undefined);
  }, [androidBridge, state.active]);
  function pick(list: FileList | null) {
    if (!list?.length) return;
    try { setSelection(selectFiles(list)); setLocalError(false); } catch { setLocalError(true); }
  }
  function chooseNative(kind: 'files' | 'folder') {
    void pickNativeSources(kind, androidBridge?.storage).then((tree) => { if (tree) { setSelection(tree); setLocalError(false); } }).catch(() => setLocalError(true));
  }
  function closeSelection() { const old = selection; setSelection(null); if (old) void old.close(); }
  function target(device: Device) {
    if (!selection) return;
    const tree = selection;
    setSelection(null);
    void androidBridge?.ui.haptic().catch(() => undefined);
    void runtime.send(tree, device);
  }
  backHandler.current = () => {
    if (state.incoming) runtime.decline();
    else if (settings) setSettings(false);
    else if (state.pairRequest) runtime.respondPair(state.pairRequest.requestId, false);
    else if (pairing) { runtime.cancelPair(); setPairing(false); }
    else if (selection) closeSelection();
    else if (renaming) setRenaming(false);
    else if (state.problem) runtime.dismiss();
  };
  const incoming = state.incoming;
  return <MotionConfig reducedMotion='user'><div className='app-shell' onDragEnter={(event) => { if (!event.dataTransfer.types.includes('Files')) return; event.preventDefault(); dragDepth.current++; setDragging(true); }} onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDragLeave={(event) => { event.preventDefault(); if (--dragDepth.current <= 0) { dragDepth.current = 0; setDragging(false); } }} onDrop={(event) => { event.preventDefault(); dragDepth.current = 0; setDragging(false); if (busy) return; void droppedFiles(event.dataTransfer.items, event.dataTransfer.files).then((tree) => { setSelection(tree); setLocalError(false); }).catch(() => setLocalError(true)); }}>
    <header className='site-header'><a className='wordmark' href='/' aria-label='Lantern'><span className='logo-mark'><Radio size={23} /></span>lantern<span className='brand-dot'>.</span></a><div className='header-actions'><button className='language-button' onClick={() => setLanguage(language === 'en' ? 'ar' : 'en')}><Globe size={16} /><span>{t.language}</span></button><span className='header-divider' /><button className='icon-button' aria-label={t.settings} title={t.settings} onClick={() => setSettings(true)}><Settings2 size={19} /></button><button className='icon-button' aria-label={t.theme} onClick={() => { const next = dark ? 'light' : 'dark'; setTheme(next); savePreference('theme', next); }}>{dark ? <Sun size={19} /> : <Moon size={19} />}</button></div></header>
    <main>
      <AnimatePresence>{(state.problem || localError) && <motion.div className='notice' role='alert' initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}><span>{localError ? t.countLimit : t[state.problem!]}</span><button className='icon-button' aria-label={t.dismiss} onClick={() => { runtime.dismiss(); setLocalError(false); }}><X size={18} /></button></motion.div>}</AnimatePresence>
      <section className='hero'><span className='network-pill'><span className={state.status === 'online' ? 'live-dot' : 'status-dot'} />{state.discovering ? t.scanningLan : state.status === 'online' && state.connectionRoute ? state.hostingOffline ? t.hostingOffline : state.connectionRoute === 'lan' ? t.lanLocal : t.cloudSignaling : t[state.status]}</span><h1>{t.nearby}</h1><p className='hero-intro'>{t.intro}</p><p className='hero-description'>{t.description}</p>
        <div className='radar' aria-hidden='true'><i /><i /><i /><div className='radar-orbit orbit-one'><Smartphone size={19} /></div><div className='radar-orbit orbit-two'><Laptop size={21} /></div><div className='radar-center'><Radio size={43} strokeWidth={1.2} /></div><span className='radar-spark' /></div>
        <div className='send-controls'><button className='primary-button' onClick={() => nativeAndroid ? chooseNative('files') : files.current?.click()} disabled={busy}><ArrowUpRight size={21} />{t.send}</button><button className='folder-button' aria-label={t.folders} title={t.folders} onClick={() => nativeAndroid ? chooseNative('folder') : folders.current?.click()} disabled={busy}><Folder size={21} /></button></div><p className='drop-caption'>{t.drop}</p><div className='hero-secondary-actions'><button className='secondary-button' onClick={() => setPairing(true)}><Radio size={17} />{t.pairDevice}</button><button className='secondary-button' onClick={() => setSettings(true)}><Settings2 size={17} />{t.settings}</button></div>
        {isNativeAndroid() && state.status !== 'online' && <button className='secondary-button' disabled={busy || state.hostingOffline} onClick={() => runtime.hostOfflineRoom?.()}><Wifi size={17} />{t.hostOfflineRoom}</button>}
        <input ref={files} className='sr-only' tabIndex={-1} type='file' multiple aria-label={t.browse} data-testid='files-input' onChange={(event) => { pick(event.currentTarget.files); event.currentTarget.value = ''; }} /><input ref={folders} className='sr-only' tabIndex={-1} type='file' multiple aria-label={t.folders} onChange={(event) => { pick(event.currentTarget.files); event.currentTarget.value = ''; }} />
      </section>
      {state.active && <Transfer transfer={state.active} t={t} language={language} cancel={() => runtime.cancel()} />}
      <section className='devices-section'><div className='section-heading'><h2>{t.devices}<span className='count-badge'>{state.devices.length}</span></h2><span className='scanning-indicator'><Wifi size={14} />{t[state.status]}</span></div>
        <AnimatePresence mode='popLayout'>{state.devices.length ? <motion.div className='device-grid' initial={{ opacity: 0 }} animate={{ opacity: 1 }}>{state.devices.map((device) => <motion.div key={device.id} layout initial={{ y: 8, opacity: 0 }} animate={{ y: 0, opacity: 1 }}><DeviceCard device={device} t={t} /></motion.div>)}</motion.div> : <motion.div className='empty-devices' initial={{ opacity: 0 }} animate={{ opacity: 1 }}><span className='empty-icon'><Radio size={24} strokeWidth={1.4} /></span><strong>{t.empty}</strong><p>{t.emptyHint}</p></motion.div>}</AnimatePresence>
        <div className='self-device'><DeviceIcon type={state.profile.type} size={20} /><div><span>{t.thisDevice}</span><strong dir='auto'>{state.profile.name}</strong></div><button className='icon-button ms-auto' aria-label={t.rename} onClick={() => { setDraft(state.profile.name); setRenaming(true); }}><Pencil size={16} /></button></div>
      </section>
      <HistorySection history={state.history} runtime={runtime} t={t} language={language} adapter={platformAdapter} />
      <div className='trust-row'><span><ShieldCheck size={15} />{t.private}</span><span><Wifi size={15} />{t.direct}</span><span><Check size={15} />{t.encrypted}</span></div>
    </main><footer><span className='footer-mark'>lantern.</span><span>{t.footer}</span><span className='footer-hint'>{t.hint}</span></footer>
    {selection && !incoming && <Sheet title={t.choose} onClose={closeSelection}><p className='muted sheet-description'>{t.chooseHint}</p><div className='selection-summary'><FileIcon size={18} /><span>{selection.manifest.fileCount} {t.files}</span><strong dir='ltr'>{formatBytes(selection.manifest.totalBytes)}</strong></div><div className='target-list'>{state.devices.map((device) => <DeviceCard key={device.id} device={device} onClick={() => target(device)} t={t} disabled={busy || state.status !== 'online'} />)}{!state.devices.length && <div className='sheet-empty'><LoaderCircle className='spin' size={22} /><p>{t.emptyHint}</p></div>}</div></Sheet>}
    {pairing && <PairingSheet state={state} runtime={runtime} t={t} now={now} onClose={() => { runtime.cancelPair(); setPairing(false); }} />}
    {state.pairRequest && <PairRequestSheet request={state.pairRequest} runtime={runtime} t={t} now={now} />}
    {settings && <SettingsSheet state={state} runtime={runtime} t={t} onClose={() => setSettings(false)} />}
    {incoming && <Sheet title={t.incoming} onClose={() => runtime.decline()}><div className='incoming-sender'><span className='device-symbol'><DeviceIcon type={incoming.peer.type} /></span><div><h2 dir='auto'>{incoming.peer.name}</h2><span className='os-badge'>{incoming.peer.os}</span></div></div><div className='selection-summary'><span>{incoming.offer.manifest.fileCount} {t.files} · {incoming.offer.manifest.entries.filter((entry) => entry.kind === 'directory').length} {t.foldersLabel}</span><strong dir='ltr'>{formatBytes(incoming.offer.manifest.totalBytes)}</strong></div><ul className='file-preview'>{incoming.offer.manifest.entries.map((entry) => <li key={entry.path}>{entry.kind === 'directory' ? <Folder size={16} /> : <FileIcon size={16} />}<bdi>{entry.path}</bdi>{entry.kind === 'file' && <small dir='ltr'>{formatBytes(BigInt(entry.size))}</small>}</li>)}</ul><p className='consent-note'>{t.consentHint}</p><p className='expiry'>{t.expires} {Math.max(0, Math.ceil((incoming.expiresAt - now) / 1000))}s</p><div className='consent-actions'><button autoFocus className='secondary-button' onClick={() => runtime.decline()}>{t.decline}</button><button className='primary-button' disabled={accepting || now >= incoming.expiresAt} onClick={() => { setAccepting(true); void runtime.accept().finally(() => setAccepting(false)); }}>{accepting ? t.storage : t.accept}</button></div></Sheet>}
    {renaming && !selection && !incoming && <Sheet title={t.rename} onClose={() => setRenaming(false)}><form onSubmit={(event) => { event.preventDefault(); runtime.rename(draft); setRenaming(false); }}><label className='input-label' htmlFor='device-name'>{t.thisDevice}</label><input autoFocus id='device-name' className='name-input' value={draft} maxLength={48} required onChange={(event) => setDraft(event.target.value)} /><button className='primary-button w-full' type='submit'>{t.save}</button></form></Sheet>}
    <AnimatePresence>{dragging && <motion.div className='drop-overlay' initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}><div><ArrowUpRight size={48} /><h2>{t.dropTitle}</h2><p>{t.dropHint}</p></div></motion.div>}</AnimatePresence>
  </div></MotionConfig>;
}
