import { useEffect, useState } from 'react';
import { Check, File as FileIcon, Folder, X } from 'lucide-react';
import type { SourceTree, ReadableSource } from '@lantern/transfer-core';
import type { Device } from '@lantern/client-sdk';
import type { ClientModel, ClientSnapshot } from './runtime';
import { formatBytes, words, type Language } from './preferences';
import { sourcePreview } from './sources';
import { deferSourceCleanup } from './transfer-queue';
import { ThumbnailUrls } from './staging';
import { diagnosticHost, diagnosticSummary, diagnosticsPayload } from './diagnostics';
import { nativeAndroid } from './server-url';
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
  return <details className='diagnostics-card'><summary>{t.diagnostics}</summary><dl><dt>{t.connectionMode}</dt><dd>{summary.route}</dd><dt>{t.transferStatus}</dt><dd>{t[state.status]}</dd><dt>WebSocket</dt><dd dir='ltr' className='bidi-isolate'>{summary.websocket || '—'}</dd><dt>{t.localIPs}</dt><dd dir='ltr' className='bidi-isolate'>{summary.localIPs.join(', ') || '—'}</dd><dt>{t.devices}</dt><dd>{summary.peers}</dd><dt>WebRTC</dt><dd>{summary.webRtc ? t.available : t.webRtcUnavailable}</dd><dt>{t.lanTcpCapability}</dt><dd>{summary.lanRelayAvailable ? t.available : t.unavailable}</dd><dt>{t.activeTransport}</dt><dd dir='ltr' className='bidi-isolate'>{summary.transport}</dd><dt>{t.lastTransportError}</dt><dd dir='auto'>{summary.lastTransportError || '—'}</dd></dl>{(state.status !== 'online' || !summary.peers) && <p className='settings-empty'>{t.networkHints}</p>}<div className='diagnostic-actions'><button className='quiet-button' disabled={state.discovering || !!state.active && !['complete', 'failed', 'cancelled', 'declined', 'interrupted', 'partial-failure'].includes(state.active.state)} onClick={() => { runtime.rescanLan?.(); setRefresh((value) => value + 1); }}>{t.rescanLan}</button><button className='quiet-button' onClick={() => copyValue(diagnosticsPayload(summary))}>{t.copyDiagnostics}</button><button className='quiet-button' disabled={!summary.lanUrls.length} onClick={() => copyValue(summary.lanUrls[0] ?? '')}>{t.copyLanUrl}</button></div><p className='copy-status' role='status'>{status}</p></details>;
}

export function PeerSelection({ peers, selected, toggle }: { peers: readonly Device[]; selected: readonly string[]; toggle: (id: string) => void }) {
  return <div className='target-list peer-selection'>{peers.map((peer) => {
    const checked = selected.includes(peer.id);
    return <label className={`device-card selectable-peer${checked ? ' peer-checked' : ''}`} key={peer.id}><input type='checkbox' aria-label={peer.name} checked={checked} onChange={() => toggle(peer.id)} /><span className='peer-check' aria-hidden='true'>{checked && <Check size={17} />}</span><span className='device-copy'><strong dir='auto'>{peer.name}</strong><small>{peer.os}</small></span></label>;
  })}</div>;
}
