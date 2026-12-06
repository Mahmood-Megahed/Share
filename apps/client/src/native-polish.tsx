import { useEffect, useState } from 'react';
import { LanternStorage } from './android-plugins';
import { LanternNativeUi } from './android-native-plugins';
import { nativeLanDiscovery } from './native-lan-discovery';
import { desktopBridge } from './desktop-bridge';
import { localHost } from './runtime';
import { nativeAndroid } from './server-url';
import { sanitizeDeviceName } from './device-name';
import type { ClientModel, ClientSnapshot } from './runtime';
import { privateIpv4, sanitizeSelfCheck, selfCheckLabels, selfCheckPayload, type SelfCheckInput, type SelfCheckReport } from './self-check';
import { copyText } from './text-ux';
import { words, type Language } from './preferences';

export function FriendlyNameSettings({ state, runtime, language }: { state: ClientSnapshot; runtime: ClientModel; language: Language }) {
  const [name, setName] = useState(state.profile.name);
  const t = words[language];
  return <form onSubmit={(event) => { event.preventDefault(); const friendly = sanitizeDeviceName(name); if (friendly) { runtime.rename(friendly); setName(friendly); } }}>
    <label className='input-label' htmlFor='settings-device-name'>{t.rename}</label>
    <input id='settings-device-name' className='name-input' dir='auto' value={name} maxLength={48} required onChange={(event) => setName(event.target.value)} />
    <button className='secondary-button' type='submit' disabled={!sanitizeDeviceName(name)}>{t.save}</button>
  </form>;
}

export function AndroidBackgroundSettings() {
  const [ignoring, setIgnoring] = useState<boolean>();
  const [error, setError] = useState(false);
  const [opening, setOpening] = useState(false);
  useEffect(() => {
    if (!nativeAndroid()) return;
    let disposed = false;
    const refresh = () => { void LanternStorage.getBatteryOptimizationStatus().then((value) => { if (!disposed) { setIgnoring(value.ignoring); setError(false); } }).catch(() => { if (!disposed) setError(true); }); };
    refresh();
    const listener = LanternNativeUi.addListener('resume', refresh);
    void listener.catch(() => undefined);
    return () => { disposed = true; void listener.then((handle) => handle.remove()).catch(() => undefined); };
  }, []);
  if (!nativeAndroid()) return null;
  return <section className='diagnostics-card'><h2 className='settings-subtitle'>Background transfers / النقل في الخلفية</h2>
    <p role='status'>Battery optimization / تحسين البطارية: <span className={`status-badge ${ignoring ? 'status-complete' : 'status-interrupted'}`}>{ignoring === undefined ? 'Unknown / غير معروف' : ignoring ? 'Exempt / مستثنى' : 'Restricted / مقيّد'}</span></p>
    <p className='muted settings-empty'>Allow background activity in your device’s battery settings for long screen-off transfers. OEM settings may also require allowing auto-start. / اسمح بالنشاط في الخلفية للنقل الطويل أثناء إطفاء الشاشة. قد تحتاج أيضاً للسماح بالتشغيل التلقائي في إعدادات الجهاز.</p>
    <button className='secondary-button' disabled={opening || ignoring === true} onClick={() => { setOpening(true); setError(false); void LanternStorage.requestBatteryOptimizationExemption().catch(() => setError(true)).finally(() => setOpening(false)); }}>Optimize for Background Transfers / تحسين النقل في الخلفية</button>
    {error && <p role='alert'>Battery settings unavailable / إعدادات البطارية غير متاحة</p>}
  </section>;
}

export async function runQuickSelfCheck(state: Pick<ClientSnapshot, 'serverUrl'>): Promise<SelfCheckReport> {
  const desktop = desktopBridge();
  if (desktop) return sanitizeSelfCheck(await desktop.runQuickSelfCheck());
  const input: SelfCheckInput = {};
  if (nativeAndroid()) {
    const [host, storage] = await Promise.all([localHost.getLocalHostStatus().catch(() => undefined), LanternStorage.checkDownloadsStorage().catch(() => undefined)]);
    input.lanIpv4 = host?.addresses ?? [];
    if (storage) Object.assign(input, storage);
    try {
      const url = new URL(state.serverUrl || host?.url || 'ws://127.0.0.1:8787/ws');
      if (privateIpv4(url.hostname) || url.hostname === '127.0.0.1') Object.assign(input, await nativeLanDiscovery.checkConnection({ host: url.hostname }));
    } catch { /* A local endpoint may not yet be selected. */ }
  } else {
    const health = await fetch('/healthz', { signal: AbortSignal.timeout(3000), cache: 'no-store', redirect: 'error' }).then(async (response) => response.ok && (await response.json() as { status?: string }).status === 'ok').catch(() => false);
    input.health = health;
    input.portReady = location.port === '8787' && health;
    try {
      const response = await fetch('/api/lan-info', { signal: AbortSignal.timeout(3000), cache: 'no-store' });
      const data = await response.json() as { urls?: unknown[] };
      input.lanIpv4 = (data.urls ?? []).flatMap((url) => { try { return typeof url === 'string' ? [new URL(url).hostname] : []; } catch { return []; } });
    } catch { /* LAN information is optional in browser deployments. */ }
  }
  return sanitizeSelfCheck(input);
}
export function QuickSelfCheck({ state }: { state: ClientSnapshot }) {
  const [report, setReport] = useState<SelfCheckReport>();
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState('');
  return <section className='diagnostics-card'><h2 className='settings-subtitle'>Quick System Self-Check / فحص سريع للاتصال</h2>
    <button className='secondary-button' disabled={running} onClick={() => { setRunning(true); setStatus(''); void runQuickSelfCheck(state).then(setReport).catch(() => { setReport(sanitizeSelfCheck({})); setStatus('Check unavailable / الفحص غير متاح'); }).finally(() => setRunning(false)); }}>{running ? 'Checking… / جارٍ الفحص…' : 'Run Quick Self-Check / فحص سريع للاتصال'}</button>
    {report && <><ul>{report.checks.map((check) => <li key={check.key}><span>{selfCheckLabels[check.key]}</span> <span className={`status-badge ${check.status === 'pass' ? 'status-complete' : 'status-interrupted'}`}>{check.status === 'pass' ? 'Pass / ناجح' : 'Warn / تنبيه'}</span><p dir='ltr' className='bidi-isolate'>{check.detail}</p></li>)}</ul><p className='muted settings-empty'>Local checks do not verify remote firewall or router access. / الفحص المحلي لا يؤكد وصول الأجهزة الأخرى عبر الجدار الناري أو الموجّه.</p><button className='quiet-button' onClick={() => { void copyText(selfCheckPayload(report)).then(() => setStatus('Copied / تم النسخ')).catch(() => setStatus('Copy failed / تعذّر النسخ')); }}>Copy Sanitized Report / نسخ تقرير الفحص</button></>}
    <p role='status' aria-live='polite'>{status}</p>
  </section>;
}
