import { Fragment, useEffect, useRef, useState } from 'react';
import { Check, File as FileIcon, Folder, X } from 'lucide-react';
import type { SourceTree, ReadableSource } from '@lantern/transfer-core';
import type { Device } from '@lantern/client-sdk';
import type { ClientModel, ClientSnapshot } from './runtime';
import { formatBytes, formatSpeed, words, type Language } from './preferences';
import { sourcePreview } from './sources';
import { deferSourceCleanup } from './transfer-queue';
import { ThumbnailUrls } from './staging';
import { diagnosticHost, diagnosticSummary, diagnosticsPayload } from './diagnostics';
import { nativeAndroid } from './server-url';
import type { LanSpeedResult } from './lan-speedtest';
import type { TransferExecution } from './transfer-timing';

function ExecutionTiming({ execution, language }: { execution: TransferExecution; language: Language }) {
  const ar = language === 'ar';
  const stages = [
    [ar ? 'قراءة الشبكة' : 'Network read', execution.networkReadMs],
    [ar ? 'كتابة الشبكة' : 'Network write', execution.networkWriteMs],
    [ar ? 'قراءة القرص' : 'Disk read', execution.diskReadMs],
    [ar ? 'كتابة القرص' : 'Disk write', execution.diskWriteMs],
  ] as const;
  return <div><p dir='ltr' className='bidi-isolate'>{execution.path}</p><dl>
    {execution.streams !== undefined && <><dt>{ar ? 'المسارات لكل ملف' : 'Streams per file'}</dt><dd dir='ltr'>{execution.streams}</dd></>}
    {execution.bufferBytes !== undefined && <><dt>{ar ? 'حجم مخزن الإدخال والإخراج' : 'I/O buffer'}</dt><dd dir='ltr'>{execution.bufferBytes / 1024} KiB</dd></>}
    {execution.bytesPerSecond !== undefined && <><dt>{words[language].transferSpeedLimit}</dt><dd dir='ltr'>{execution.bytesPerSecond ? `${execution.bytesPerSecond / 1_000_000} MB/s` : words[language].unlimited}</dd></>}
    {stages.map(([label, ms]) => ms === undefined ? null : <Fragment key={label}><dt>{label}</dt><dd dir='ltr'>{ms.toFixed(1)} ms</dd></Fragment>)}
  </dl></div>;
}

function Thumbnail({ source, mime }: { source: ReadableSource; mime: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const urls = new ThumbnailUrls();
    let active = true;
    setUrl(undefined);
    void (async () => {
      if (!mime.startsWith('image/')) return;
      let blob = sourcePreview(source);
      // Native previews use bounded reads; large files keep their lightweight file icon.
      if (!blob && source.size <= 8n * 1024n * 1024n) {
        const chunks: ArrayBuffer[] = [];
        for (let offset = 0n; offset < source.size && active;) {
          const bytes = await source.read(offset, Number(source.size - offset < 65536n ? source.size - offset : 65536n));
          if (!bytes.length) return;
          chunks.push(Uint8Array.from(bytes).buffer); offset += BigInt(bytes.length);
        }
        blob = new Blob(chunks, { type: mime });
      }
      if (active && blob) setUrl(urls.create(blob));
    })().catch(() => undefined);
    return () => { active = false; deferSourceCleanup(source, () => urls.clear()); };
  }, [source, mime]);
  return url ? <img className='staged-thumbnail' src={url} alt='' decoding='async' /> : <FileIcon size={20} aria-hidden='true' />;
}
export function StagingPreview({ tree, language, remove }: { tree: SourceTree; language: Language; remove: (path: string) => void }) {
  const t = words[language];
  return <><div className='selection-summary' role='status'><span>{tree.manifest.entries.length} {t.stagedItems} · {tree.manifest.fileCount} {t.files}</span><strong dir='ltr' className='bidi-isolate'>{formatBytes(tree.manifest.totalBytes)}</strong></div><ul className='staged-list'>{tree.manifest.entries.map((entry) => <li key={entry.path}>{entry.kind === 'directory' ? <Folder size={20} /> : tree.sources[entry.fileIndex] ? <Thumbnail source={tree.sources[entry.fileIndex]!} mime={entry.mime} /> : <FileIcon size={20} />}<span className='staged-name bidi-isolate' dir='ltr'>{entry.path}</span><small dir='ltr' className='bidi-isolate'>{entry.kind === 'file' ? formatBytes(BigInt(entry.size)) : '—'}</small><button className='icon-button' aria-label={`${t.removeItem} ${entry.path}`} onClick={() => remove(entry.path)}><X size={16} /></button></li>)}</ul></>;
}
export function DiagnosticsCard({ state, runtime, language, copy }: { state: ClientSnapshot; runtime: ClientModel; language: Language; copy: (text: string) => Promise<void> }) {
  const t = words[language];
  const [urls, setUrls] = useState<string[]>([]);
  const [ips, setIPs] = useState<string[]>([]);
  const [status, setStatus] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [testingSpeed, setTestingSpeed] = useState(false);
  const [speed, setSpeed] = useState<LanSpeedResult>();
  const [speedFailure, setSpeedFailure] = useState<{ reason: string; status?: number; detail?: string }>();
  const failureReason = speedFailure?.reason === 'http' ? t.lanSpeedHttp.replace('{status}', String(speedFailure.status ?? '—')) : ({ network: t.lanSpeedNetwork, timeout: t.lanSpeedTimeout, notConnected: t.lanSpeedNotConnected, busy: t.lanSpeedBusy, incomplete: t.lanSpeedIncomplete } as Record<string, string>)[speedFailure?.reason ?? ''] ?? t.lanSpeedNetwork;
  const failureText = language === 'en' && speedFailure?.detail ? `${failureReason} (${speedFailure.detail})` : failureReason;
  const testSpeed = async () => {
    if (!runtime.testLanSpeed || testingSpeed) return;
    setTestingSpeed(true); setSpeed(undefined); setSpeedFailure(undefined);
    try { setSpeed(await runtime.testLanSpeed()); }
    catch (error) {
      const detail = error instanceof Error ? error.message.replace(/[\r\n\t]/gu, ' ').slice(0, 160) : undefined;
      setSpeedFailure(error && typeof error === 'object' && 'reason' in error && typeof error.reason === 'string' ? { reason: error.reason, ...('status' in error && typeof error.status === 'number' ? { status: error.status } : {}), ...('detail' in error && typeof error.detail === 'string' ? { detail: error.detail } : {}) } : { reason: 'network', ...(detail ? { detail } : {}) });
    }
    finally { setTestingSpeed(false); }
  };
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const update = async () => {
      try {
        let values: string[] = [];
        if (nativeAndroid()) {
          const host = await diagnosticHost.getLocalHostStatus();
          if (active) setIPs(host.addresses ?? []);
          if (host.lanUrl) values.push(host.lanUrl);
        } else {
          const response = await fetch('/api/lan-info', { cache: 'no-store', signal: controller.signal });
          if (!response.ok) return;
          const data: unknown = await response.json();
          if (data && typeof data === 'object' && 'urls' in data && Array.isArray(data.urls)) values = data.urls.filter((url): url is string => typeof url === 'string').slice(0, 16);
        }
        if (active) setUrls(values);
      } catch { /* The connection status remains visible when discovery is unavailable. */ }
    };
    setUrls([]); setIPs([]); void update();
    const timer = setInterval(() => { void update(); }, 5000);
    return () => { active = false; controller.abort(); clearInterval(timer); };
  }, [state.serverUrl, state.hostingOffline, refresh]);
  const summary = diagnosticSummary(state, urls, typeof RTCPeerConnection === 'function' && globalThis.isSecureContext !== false, ips);
  const copyValue = (value: string) => { void copy(value).then(() => setStatus(t.copied)).catch(() => setStatus(t.copyFailed)); };
  return <details className='diagnostics-card'><summary>{t.diagnostics}</summary><div className='accordion-grid'><div className='accordion-inner'><dl><dt>{t.connectionMode}</dt><dd>{state.hostingOffline ? t.hostingOffline : state.connectionRoute === 'lan' ? t.lanLocal : state.connectionRoute === 'cloud' ? t.cloudSignaling : '—'}</dd><dt>{t.lanHubStatus}</dt><dd>{state.hubMode === 'desktop' ? t.lanHubDesktop : state.hubMode === 'this-device' ? t.lanHubThisDevice : state.hubMode === 'nearby-android' ? t.lanHubNearbyAndroid : '—'}</dd><dt>{t.transferStatus}</dt><dd>{t[state.status]}</dd><dt>WebSocket</dt><dd dir='ltr' className='bidi-isolate'>{summary.websocket || '—'}</dd><dt>{t.localIPs}</dt><dd dir='ltr' className='bidi-isolate'>{summary.localIPs.join(', ') || '—'}</dd><dt>{t.devices}</dt><dd>{summary.peers}</dd><dt>WebRTC</dt><dd>{summary.webRtc ? t.available : t.webRtcUnavailable}</dd><dt>{t.lanTcpCapability}</dt><dd>{summary.lanRelayAvailable ? t.available : t.unavailable}</dd><dt>{t.activeTransport}</dt><dd dir='ltr' className='bidi-isolate'>{summary.transport}</dd><dt>{t.lastTransportError}</dt><dd dir='auto'>{summary.lastTransportError || '—'}</dd></dl>{summary.lastTransferTiming && <section aria-label={t.lastTransferTiming}><h3 className='settings-subtitle'>{t.lastTransferTiming}</h3><p dir='ltr' className='bidi-isolate'>{summary.lastTransferTiming.transport} · {summary.lastTransferTiming.fileCount} {t.files} · {summary.lastTransferTiming.effectiveMBps.toFixed(2)} MB/s · {t[summary.lastTransferTiming.status]}</p><dl><dt>{t.handshakeTiming}</dt><dd dir='ltr'>{summary.lastTransferTiming.handshakeMs.toFixed(1)} ms</dd><dt>{t.networkTiming}</dt><dd dir='ltr'>{summary.lastTransferTiming.networkTransferMs.toFixed(1)} ms</dd><dt>{t.publishTiming}</dt><dd dir='ltr'>{summary.lastTransferTiming.hashAndPublishMs.toFixed(1)} ms</dd></dl>{summary.lastTransferTiming.executions?.map((execution, index) => <ExecutionTiming key={index} execution={execution} language={language} />)}<p className='settings-empty'>{t.timingHint}</p></section>}{(state.status !== 'online' || !summary.peers) && <p className='settings-empty'>{t.networkHints}</p>}<section aria-live='polite'>{speed && <><dl><dt>{t.lanAggregateSpeed}</dt><dd dir='ltr'>{formatSpeed(speed.megabytesPerSecond * 1_000_000, language)}</dd><dt>{t.lanRoundTrip}</dt><dd dir='ltr'>{speed.latencyMs.toFixed(1)} {t.milliseconds}</dd><dt>{t.lanProbeStreams}</dt><dd>{speed.streamCount ?? 1}</dd></dl><p className='settings-empty'>{speed.target === 'local' ? t.lanSpeedLocal : t.lanSpeedRemote}</p></>}{speedFailure && <p role='status'>{t.lanSpeedFailed} {failureText}</p>}</section><div className='diagnostic-actions'><button className='quiet-button' disabled={testingSpeed || !runtime.testLanSpeed || state.status !== 'online' || state.connectionRoute !== 'lan' || !!state.active && !['complete', 'failed', 'cancelled', 'declined', 'interrupted', 'partial-failure'].includes(state.active.state)} onClick={() => { void testSpeed(); }}>{testingSpeed ? t.testingLanSpeed : t.testLanSpeed}</button><button className='quiet-button' disabled={state.discovering || !!state.active && !['complete', 'failed', 'cancelled', 'declined', 'interrupted', 'partial-failure'].includes(state.active.state)} onClick={() => { runtime.rescanLan?.(); setRefresh((value) => value + 1); }}>{t.rescanLan}</button><button className='quiet-button' onClick={() => copyValue(diagnosticsPayload(summary))}>{t.copyDiagnostics}</button><button className='quiet-button' disabled={!summary.lanUrls.length} onClick={() => copyValue(summary.lanUrls[0] ?? '')}>{t.copyLanUrl}</button></div><p className='copy-status' role='status'>{status}</p></div></div></details>;
}

function PeerTarget({ peer, multi, checked, disabled, tap, group, focus }: { peer: Device; multi: boolean; checked: boolean; disabled: boolean; tap: () => void; group: () => void; focus: () => void }) {
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  const cancel = () => { if (press.current) clearTimeout(press.current.timer); press.current = null; };
  useEffect(() => { const scrolling = () => { if (press.current) { cancel(); suppressClick.current = true; } }; document.addEventListener('scroll', scrolling, true); return () => { cancel(); document.removeEventListener('scroll', scrolling, true); }; }, []);
  const enter = () => { cancel(); suppressClick.current = true; group(); navigator.vibrate?.(20); };
  return <button className={`device-card selectable-peer${checked ? ' peer-checked' : ''}`} disabled={disabled} aria-pressed={multi ? checked : undefined} onFocus={focus}
    onPointerDown={(event) => { if (event.button !== 0 || event.isPrimary === false) return; cancel(); suppressClick.current = false; press.current = { x: event.clientX, y: event.clientY, timer: setTimeout(enter, 400) }; }}
    onPointerMove={(event) => { const start = press.current; if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) { cancel(); suppressClick.current = true; } }}
    onPointerUp={cancel} onPointerCancel={() => { cancel(); suppressClick.current = true; }} onPointerLeave={cancel} onLostPointerCapture={cancel}
    onContextMenu={(event) => { event.preventDefault(); if (!multi) enter(); }}
    onClick={() => { if (suppressClick.current) { suppressClick.current = false; return; } tap(); }}>
    {multi && <span className='peer-check' aria-hidden='true'>{checked && <Check size={17} />}</span>}<span className='device-copy'><strong dir='auto'>{peer.name}</strong><small>{peer.os}</small></span>
  </button>;
}
export function PeerTargets({ peers, selected, multi, disabled, tap, group, focus }: { peers: readonly Device[]; selected: readonly string[]; multi: boolean; disabled: boolean; tap: (peer: Device) => void; group: (id: string) => void; focus: (id: string) => void }) {
  return <div className='target-list peer-selection'>{peers.map((peer) => <PeerTarget key={peer.id} peer={peer} multi={multi} checked={multi && selected.includes(peer.id)} disabled={disabled} tap={() => tap(peer)} group={() => group(peer.id)} focus={() => focus(peer.id)} />)}</div>;
}
