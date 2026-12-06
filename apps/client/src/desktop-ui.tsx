import { taskbarProgress } from './taskbar-progress';
import { LanternStorage } from './android-plugins';
import { useEffect, useRef, useState } from 'react';
import type { Language } from './preferences';
import { APP_VERSION } from './updates';
import { desktopBridge, type DesktopSettings as Settings, type DesktopDiagnostics as Diagnostics } from './desktop-bridge';
import type { ClientSnapshot } from './runtime';

export function DesktopSettings() {
  const desktop = desktopBridge();
  const [folder, setFolder] = useState('');
  const [hotkey, setHotkey] = useState<Settings>();
  const [savingHotkey, setSavingHotkey] = useState(false);
  const [savingSendTo, setSavingSendTo] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [cleanup, setCleanup] = useState('');
  const [cleaning, setCleaning] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { let mounted = true; void desktop?.getSettings().then((value) => { if (mounted) { setFolder(value.downloadsFolder); setHotkey(value); } }).catch(() => { if (mounted) setError('Could not load downloads folder'); }); return () => { mounted = false; }; }, [desktop]);
  if (!desktop) return null;
  return <section><label className='input-label' htmlFor='duplicate-policy'>Duplicate files / الملفات المكررة</label><select id='duplicate-policy' className='name-input' value={hotkey?.duplicatePolicy ?? 'auto-rename'} disabled={!hotkey || savingPolicy} onChange={(event) => { setSavingPolicy(true); setError(''); void desktop.setDuplicatePolicy(event.target.value as 'auto-rename' | 'skip-identical').then(setHotkey).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Could not save duplicate policy')).finally(() => setSavingPolicy(false)); }}><option value='auto-rename'>Auto-Rename (1) / إعادة التسمية (1)</option><option value='skip-identical'>Skip Identical / تخطي الملفات المطابقة</option></select>{hotkey?.sendToAvailable && <label className='toggle-row'><input type='checkbox' role='switch' aria-label={'Add to Windows Send to Menu / إضافة لقائمة «إرسال إلى» في ويندوز'} checked={hotkey.sendToEnabled ?? false} disabled={savingSendTo} onChange={(event) => { setSavingSendTo(true); setError(''); void desktop.setSendToEnabled(event.target.checked).then(setHotkey).catch(() => setError('Could not update SendTo / تعذر تحديث قائمة إرسال إلى')).finally(() => setSavingSendTo(false)); }} /><span>Add to Windows 'Send to' Menu / إضافة لقائمة «إرسال إلى» في ويندوز</span></label>}<label className='toggle-row'><input type='checkbox' role='switch' aria-label='Global summon hotkey / اختصار إظهار التطبيق' checked={hotkey?.hotkeyEnabled ?? true} disabled={!hotkey || savingHotkey} onChange={(event) => { setSavingHotkey(true); setError(''); void desktop.setHotkeyEnabled(event.target.checked).then(setHotkey).catch(() => setError('Could not save hotkey / تعذر حفظ الاختصار')).finally(() => setSavingHotkey(false)); }} /><span>Global summon hotkey / اختصار إظهار التطبيق <bdi dir='ltr' className='bidi-isolate'>Ctrl+Shift+L</bdi></span></label>{hotkey?.hotkeyEnabled && !hotkey.hotkeyRegistered && <p role='status'>Shortcut unavailable; another app may be using it. / الاختصار غير متاح؛ قد يستخدمه تطبيق آخر.</p>}<h2 className='settings-subtitle'>Downloads folder / مجلد التنزيلات</h2><p dir='ltr' className='bidi-isolate'>{folder}</p><button className='quiet-button' onClick={() => { setError(''); void desktop.pickDownloadsFolder().then((value) => setFolder(value.downloadsFolder)).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Could not change downloads folder')); }}>Change save folder / تغيير مجلد الحفظ</button><button className='quiet-button' disabled={cleaning} onClick={() => { setCleaning(true); setError(''); void desktop.cleanTempFiles().then((value) => setCleanup(`${value.reclaimedBytes} bytes reclaimed / بايت تم تحريرها · ${value.removedFiles} files / ملفات${value.failedFiles ? ` · ${value.failedFiles} could not be cleaned / تعذر تنظيفها` : ''}`)).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Cleanup failed / تعذر التنظيف')).finally(() => setCleaning(false)); }}>Clean Temp Files / تنظيف الملفات المؤقتة</button><p role='status'>{cleanup}</p>{error && <p role='alert'>{error}</p>}</section>;
}
export function DesktopDiagnostics() {
  const desktop = desktopBridge();
  const [diagnostics, setDiagnostics] = useState<Diagnostics>();
  const [status, setStatus] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let mounted = true;
    void desktop?.getDiagnostics().then((value) => { if (mounted) setDiagnostics(value); }).catch(() => { if (mounted) setStatus('LAN check failed / تعذر فحص الشبكة'); });
    return () => { mounted = false; };
  }, [desktop, refresh]);
  if (!desktop) return null;
  return <details className='diagnostics-card'><summary>Desktop Diagnostics / تشخيص سطح المكتب</summary><p dir='ltr' className='bidi-isolate'>LanShare v{diagnostics?.version ?? APP_VERSION} · TCP {diagnostics?.port ?? 8787}</p>{diagnostics && !diagnostics.addresses.length && <p>No active LAN IPv4 address / لا يوجد عنوان IPv4 للشبكة المحلية</p>}<ul>{diagnostics?.addresses.map((entry) => <li key={entry.address}><span dir='ltr' className='bidi-isolate'>{entry.url}</span> · {entry.reachable ? 'Reachable locally / متاح محلياً' : 'Not reachable locally / غير متاح محلياً'}</li>)}</ul><p>Reachability from other devices is not verified by this local check. / لا يؤكد هذا الفحص المحلي إمكانية الاتصال من الأجهزة الأخرى.</p><p>Copy the command, review it, then run it in PowerShell as Administrator to allow inbound TCP 8787 on Private networks from the local subnet. / انسخ الأمر وراجعه ثم شغّله في PowerShell كمسؤول للسماح بالمنفذ 8787 على الشبكات الخاصة من الشبكة المحلية.</p><div className='diagnostic-actions'><button className='quiet-button' onClick={() => { setStatus(''); setRefresh((value) => value + 1); }}>Check LAN / فحص الشبكة</button><button className='quiet-button' onClick={() => { void desktop.copyFirewallFixCommand().then(() => setStatus('Command copied / تم نسخ الأمر')).catch(() => setStatus('Copy failed / تعذر النسخ')); }}>Copy Firewall Fix Command / نسخ أمر فتح الجدار الناري</button></div><p role='status'>{status}</p></details>;
}
export function DesktopSavedFile({ path, mimeType = 'application/octet-stream' }: { path: string; mimeType?: string | undefined }) {
  const [error, setError] = useState(false);
  const desktop = desktopBridge();
  if (!desktop && !path.startsWith('content://')) return null;
  return <><span className='received-file-name bidi-isolate' dir='ltr'>{path}</span><button className='primary-button' onClick={() => { setError(false); void (desktop ? desktop.openSavedFile(path) : LanternStorage.openSavedFile?.({ uriOrPath: path, mimeType }) ?? Promise.reject(new Error('Viewer unavailable'))).catch(() => setError(true)); }}>Open / فتح</button><button className='quiet-button' onClick={() => { setError(false); void (desktop ? desktop.showInFolder(path) : LanternStorage.showInDownloads({ uri: path })).catch(() => setError(true)); }}>Open Folder / فتح المجلد</button>{error && <p role='alert'>File unavailable or no viewer installed / الملف غير متاح أو لا يوجد تطبيق لفتحه</p>}</>;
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
export function DesktopLifecycle({ state }: { state: ClientSnapshot }) {
  const desktop = desktopBridge();
  const active = !!state.active && !['complete', 'cancelled', 'failed', 'interrupted', 'partial-failure', 'declined'].includes(state.active.state);
  const progress = taskbarProgress(state.active);
  useEffect(() => { void desktop?.setTaskbarProgress?.(progress).catch(() => undefined); }, [desktop, progress.value, progress.mode]);
  useEffect(() => () => { void desktop?.setTaskbarProgress?.({ value: -1, mode: 'none' }).catch(() => undefined); }, [desktop]);
  const incoming = state.incoming?.offer.transferId;
  const sender = state.incoming?.peer.name;
  useEffect(() => { void desktop?.setTransferPaused(state.active?.paused === true).catch(() => undefined); }, [desktop, state.active?.paused]);
  useEffect(() => { void desktop?.setTransferActive(active).catch(() => undefined); }, [desktop, active]);
  useEffect(() => () => { void desktop?.setTransferActive(false).catch(() => undefined); }, [desktop]);
  useEffect(() => { if (incoming) void desktop?.notifyIncoming(`Incoming transfer from ${sender ?? 'a nearby device'} / طلب استلام`).catch(() => undefined); }, [desktop, incoming, sender]);
  return null;
}
