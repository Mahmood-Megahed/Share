import { taskbarProgress } from './taskbar-progress';
import { LanternStorage } from './android-plugins';
import { useEffect, useRef, useState } from 'react';
import { words, type Language } from './preferences';
import { APP_VERSION } from './updates';
import { desktopBridge, type DesktopSettings as Settings, type DesktopDiagnostics as Diagnostics } from './desktop-bridge';
import type { ClientSnapshot } from './runtime';

export function DesktopSettings({ language = 'en' }: { language?: Language }) {
  const desktop = desktopBridge();
  const t = words[language];
  const [folder, setFolder] = useState('');
  const [hotkey, setHotkey] = useState<Settings>();
  const [savingHotkey, setSavingHotkey] = useState(false);
  const [savingSendTo, setSavingSendTo] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [cleanup, setCleanup] = useState<{ reclaimedBytes: number; removedFiles: number; failedFiles: number }>();
  const [cleaning, setCleaning] = useState(false);
  const [error, setError] = useState<keyof typeof words.en>();
  useEffect(() => {
    let mounted = true;
    void desktop?.getSettings().then((value) => { if (mounted) { setFolder(value.downloadsFolder); setHotkey(value); } }).catch(() => { if (mounted) setError('loadFolderFailed'); });
    return () => { mounted = false; };
  }, [desktop]);
  if (!desktop) return null;
  return <section>
    <label className='input-label' htmlFor='duplicate-policy'>{t.duplicateFiles}</label>
    <select id='duplicate-policy' className='name-input' value={hotkey?.duplicatePolicy ?? 'auto-rename'} disabled={!hotkey || savingPolicy} onChange={(event) => {
      setSavingPolicy(true); setError(undefined);
      void desktop.setDuplicatePolicy(event.target.value as 'auto-rename' | 'skip-identical').then(setHotkey).catch(() => setError('savePolicyFailed')).finally(() => setSavingPolicy(false));
    }}><option value='auto-rename'>{t.autoRename}</option><option value='skip-identical'>{t.skipIdentical}</option></select>
    {hotkey?.sendToAvailable && <label className='toggle-row'><input type='checkbox' role='switch' aria-label={t.sendToMenu} checked={hotkey.sendToEnabled ?? false} disabled={savingSendTo} onChange={(event) => {
      setSavingSendTo(true); setError(undefined);
      void desktop.setSendToEnabled(event.target.checked).then(setHotkey).catch(() => setError('sendToFailed')).finally(() => setSavingSendTo(false));
    }} /><span>{t.sendToMenu}</span></label>}
    <label className='toggle-row'><input type='checkbox' role='switch' aria-label={t.summonHotkey} checked={hotkey?.hotkeyEnabled ?? false} disabled={!hotkey || savingHotkey} onChange={(event) => {
      setSavingHotkey(true); setError(undefined);
      void desktop.setHotkeyEnabled(event.target.checked).then(setHotkey).catch(() => setError('hotkeyFailed')).finally(() => setSavingHotkey(false));
    }} /><span>{t.summonHotkey} <bdi dir='ltr' className='bidi-isolate'>Ctrl+Alt+L</bdi></span></label>
    {hotkey?.hotkeyEnabled && !hotkey.hotkeyRegistered && <p role='status'>{t.shortcutUnavailable}</p>}
    <h2 className='settings-subtitle'>{t.downloadsFolder}</h2><p dir='ltr' className='bidi-isolate'>{folder}</p>
    <div className='diagnostic-actions'><button className='quiet-button' onClick={() => {
      setError(undefined); void desktop.pickDownloadsFolder().then((value) => setFolder(value.downloadsFolder)).catch(() => setError('changeFolderFailed'));
    }}>{t.changeSaveFolder}</button><button className='quiet-button' disabled={cleaning} onClick={() => {
      setCleaning(true); setError(undefined);
      void desktop.cleanTempFiles().then(setCleanup).catch(() => setError('cleanupFailed')).finally(() => setCleaning(false));
    }}>{t.cleanTempFiles}</button></div>
    <p role='status'>{cleanup && `${cleanup.reclaimedBytes} ${t.bytesReclaimed} · ${cleanup.removedFiles} ${t.filesCleaned}${cleanup.failedFiles ? ` · ${cleanup.failedFiles} ${t.filesNotCleaned}` : ''}`}</p>
    {error && <p role='alert'>{t[error]}</p>}
  </section>;
}
export function DesktopDiagnostics({ language = 'en' }: { language?: Language }) {
  const desktop = desktopBridge();
  const t = words[language];
  const [diagnostics, setDiagnostics] = useState<Diagnostics>();
  const [status, setStatus] = useState<keyof typeof words.en>();
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let mounted = true;
    void desktop?.getDiagnostics().then((value) => { if (mounted) setDiagnostics(value); }).catch(() => { if (mounted) setStatus('lanCheckFailed'); });
    return () => { mounted = false; };
  }, [desktop, refresh]);
  if (!desktop) return null;
  return <details className='diagnostics-card'><summary>{t.desktopDiagnostics}</summary>
    <p dir='ltr' className='bidi-isolate'>LanShare v{diagnostics?.version ?? APP_VERSION} · TCP {diagnostics?.port ?? 8787}</p>
    {diagnostics && !diagnostics.addresses.length && <p>{t.noLanIpv4}</p>}
    <ul>{diagnostics?.addresses.map((entry) => <li key={entry.address}><span dir='ltr' className='bidi-isolate'>{entry.url}</span> · {entry.reachable ? t.reachableLocally : t.unreachableLocally}</li>)}</ul>
    <p>{t.reachabilityHint}</p><p>{t.firewallHint}</p>
    <div className='diagnostic-actions'><button className='quiet-button' onClick={() => { setStatus(undefined); setRefresh((value) => value + 1); }}>{t.checkLan}</button><button className='quiet-button' onClick={() => {
      void desktop.copyFirewallFixCommand().then(() => setStatus('commandCopied')).catch(() => setStatus('copyFailed'));
    }}>{t.copyFirewallCommand}</button></div><p role='status'>{status && t[status]}</p>
  </details>;
}
export function DesktopSavedFile({ path, mimeType = 'application/octet-stream', language = 'en', compact = false }: { path: string; mimeType?: string | undefined; language?: Language; compact?: boolean }) {
  const [error, setError] = useState(false);
  const desktop = desktopBridge();
  const t = words[language];
  if (!desktop && !path.startsWith('content://')) return null;
  return <>{!compact && <span className='received-file-name bidi-isolate' dir='ltr'>{path}</span>}<button className='primary-button' onClick={() => { setError(false); void (desktop ? desktop.openSavedFile(path) : LanternStorage.openSavedFile?.({ uriOrPath: path, mimeType }).then((result) => { if (result.opened === false) throw new Error('Viewer unavailable'); }) ?? Promise.reject(new Error('Viewer unavailable'))).catch(() => setError(true)); }}>{t.openSavedFile}</button>{!compact && <button className='quiet-button' onClick={() => { setError(false); void (desktop ? desktop.showInFolder(path) : LanternStorage.showInDownloads({ uri: path })).catch(() => setError(true)); }}>{t.openFolder}</button>}{error && <p role='alert'>{t.fileUnavailable}</p>}</>;
}
export function AutoAcceptedNotice({ state, language }: { state: ClientSnapshot; language: Language }) {
  const shown = useRef(new Set<string>());
  const [message, setMessage] = useState('');
  const active = state.active;
  useEffect(() => {
    if (!active?.autoAccepted || active.direction !== 'receive' || active.state !== 'complete' || !active.verified || shown.current.has(active.id)) return;
    shown.current.add(active.id);
    const body = language === 'ar' ? `اكتمل الاستلام من ${active.peer.name}` : `Received from ${active.peer.name}`;
    setMessage(body); void desktopBridge()?.notifyIncoming(body.slice(0, 300)).catch(() => undefined);
  }, [active, language]);
  useEffect(() => { if (!message) return; const timer = setTimeout(() => setMessage(''), 6000); return () => clearTimeout(timer); }, [message]);
  return message ? <div className='completion-toast' role='status'>{message}</div> : null;
}
export function ClipboardNotice({ state, language }: { state: ClientSnapshot; language: Language }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => { if (!state.clipboardNotice) return; setVisible(true); const timer = setTimeout(() => setVisible(false), 4000); return () => clearTimeout(timer); }, [state.clipboardNotice]);
  return visible ? <div className='completion-toast' role='status'>{language === 'ar' ? 'تم نسخ النص من الجهاز الموثوق' : 'Text copied from trusted device'}</div> : null;
}
export function DesktopLifecycle({ state, language = 'en' }: { state: ClientSnapshot; language?: Language }) {
  const desktop = desktopBridge();
  useEffect(() => { void desktop?.setLanguage?.(language).catch(() => undefined); }, [desktop, language]);
  useEffect(() => {
    const peers = state.status === 'online' && state.connectionRoute === 'lan' && state.connectionMode !== 'cloud' ? state.devices.slice(0, 6).map((peer) => ({ deviceId: peer.id, name: peer.name.replace(/[&\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 80) })).filter((peer) => peer.name) : [];
    void desktop?.reportOnlinePeers?.(peers).catch(() => undefined);
  }, [desktop, state.devices, state.status, state.connectionRoute, state.connectionMode]);
  useEffect(() => { const clear = () => { void desktop?.reportOnlinePeers?.([]).catch(() => undefined); }; window.addEventListener('pagehide', clear); return () => { window.removeEventListener('pagehide', clear); clear(); }; }, [desktop]);
  const active = !!state.active && !['complete', 'cancelled', 'failed', 'interrupted', 'partial-failure', 'declined'].includes(state.active.state);
  const progress = taskbarProgress(state.active);
  useEffect(() => { void desktop?.setTaskbarProgress?.(progress).catch(() => undefined); }, [desktop, progress.value, progress.mode]);
  useEffect(() => () => { void desktop?.setTaskbarProgress?.({ value: -1, mode: 'none' }).catch(() => undefined); }, [desktop]);
  const incoming = state.incoming?.offer.transferId;
  const sender = state.incoming?.peer.name;
  useEffect(() => { void desktop?.setTransferPaused(state.active?.paused === true).catch(() => undefined); }, [desktop, state.active?.paused]);
  useEffect(() => { void desktop?.setTransferActive(active).catch(() => undefined); }, [desktop, active]);
  useEffect(() => () => { void desktop?.setTransferActive(false).catch(() => undefined); }, [desktop]);
  useEffect(() => { const t = words[language]; if (incoming) void desktop?.notifyIncoming(`${t.incomingTransferFrom} ${sender ?? t.unknown}`).catch(() => undefined); }, [desktop, incoming, sender, language]);
  return null;
}
