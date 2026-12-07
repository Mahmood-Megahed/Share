import { useEffect, useState } from 'react';
import { LanternStorage } from './android-plugins';
import { LanternNativeUi } from './android-native-plugins';
import { nativeLanDiscovery } from './native-lan-discovery';
import { desktopBridge } from './desktop-bridge';
import { localHost } from './runtime';
import { nativeAndroid } from './server-url';
import { sanitizeDeviceName } from './device-name';
import type { ClientModel, ClientSnapshot } from './runtime';
import { privateIpv4, sanitizeSelfCheck, selfCheckPayload, type SelfCheckInput, type SelfCheckReport } from './self-check';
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

export function AndroidBackgroundSettings({ language = 'en' }: { language?: Language }) {
  const t = words[language];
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
  return <section className='diagnostics-card'><h2 className='settings-subtitle'>{t.backgroundTransfers}</h2>
    <p role='status'>{t.batteryOptimization}: <span className={`status-badge ${ignoring ? 'status-complete' : 'status-interrupted'}`}>{ignoring === undefined ? t.unknownStatus : ignoring ? t.exempt : t.restricted}</span></p>
    <p className='muted settings-empty'>{t.backgroundHint}</p>
    <button className='secondary-button' disabled={opening || ignoring === true} onClick={() => { setOpening(true); setError(false); void LanternStorage.requestBatteryOptimizationExemption().catch(() => setError(true)).finally(() => setOpening(false)); }}>{t.optimizeBackground}</button>
    {error && <p role='alert'>{t.batteryUnavailable}</p>}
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
export function QuickSelfCheck({ state, language = 'en' }: { state: ClientSnapshot; language?: Language }) {
  const t = words[language];
  const [report, setReport] = useState<SelfCheckReport>();
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState<keyof typeof words.en>();
  const labels = { health: t.selfCheckHealth, lanIpv4: t.selfCheckIpv4, port: t.selfCheckPort, downloads: t.selfCheckDownloads, space: t.selfCheckSpace };
  const detail = (check: SelfCheckReport['checks'][number]) => {
    switch (check.key) {
      case 'health': return check.status === 'pass' ? t.responding : t.notChecked;
      case 'lanIpv4': return check.status === 'pass' ? check.detail : t.noLanIpv4;
      case 'port': return check.status === 'pass' ? t.portReady : t.portUnavailable;
      case 'downloads': return check.status === 'pass' ? t.downloadsWritable : t.downloadsUnavailable;
      case 'space': { const bytes = /^(\d+) bytes available$/u.exec(check.detail)?.[1]; return bytes ? `${bytes} ${t.bytesAvailable}` : t.unknownStatus; }
    }
  };
  return <section className='diagnostics-card'><h2 className='settings-subtitle'>{t.quickSelfCheck}</h2>
    <button className='secondary-button' disabled={running} onClick={() => { setRunning(true); setStatus(undefined); void runQuickSelfCheck(state).then(setReport).catch(() => { setReport(sanitizeSelfCheck({})); setStatus('checkUnavailable'); }).finally(() => setRunning(false)); }}>{running ? t.checking : t.runSelfCheck}</button>
    {report && <><ul>{report.checks.map((check) => <li key={check.key}><span>{labels[check.key]}</span> <span className={`status-badge ${check.status === 'pass' ? 'status-complete' : 'status-interrupted'}`}>{check.status === 'pass' ? t.pass : t.warn}</span><p dir='auto' className='bidi-isolate'>{detail(check)}</p></li>)}</ul><p className='muted settings-empty'>{t.selfCheckHint}</p><button className='quiet-button' onClick={() => { void copyText(selfCheckPayload(report)).then(() => setStatus('copied')).catch(() => setStatus('copyFailed')); }}>{t.copyDiagnostics}</button></>}
    <p role='status' aria-live='polite'>{status && t[status]}</p>
  </section>;
}
