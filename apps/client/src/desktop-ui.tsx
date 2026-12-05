import { useEffect, useState } from 'react';
import { desktopBridge } from './desktop-bridge';
import type { ClientSnapshot } from './runtime';

export function DesktopSettings() {
  const desktop = desktopBridge();
  const [folder, setFolder] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { let mounted = true; void desktop?.getSettings().then((value) => { if (mounted) setFolder(value.downloadsFolder); }).catch(() => { if (mounted) setError('Could not load downloads folder'); }); return () => { mounted = false; }; }, [desktop]);
  if (!desktop) return null;
  return <section><h2 className='settings-subtitle'>Downloads folder / مجلد التنزيلات</h2><p dir='auto'>{folder}</p><button className='quiet-button' onClick={() => { setError(''); void desktop.pickDownloadsFolder().then((value) => setFolder(value.downloadsFolder)).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Could not change downloads folder')); }}>Change save folder / تغيير مجلد الحفظ</button>{error && <p role='alert'>{error}</p>}</section>;
}
export function DesktopSavedFile({ path }: { path: string }) {
  const [error, setError] = useState(false);
  const desktop = desktopBridge();
  if (!desktop) return null;
  return <><span className='received-file-name' dir='auto'>{path}</span><button className='primary-button' onClick={() => { setError(false); void desktop.showInFolder(path).catch(() => setError(true)); }}>Open Folder / فتح المجلد</button>{error && <p role='alert'>Could not open folder / تعذر فتح المجلد</p>}</>;
}
export function DesktopLifecycle({ state }: { state: ClientSnapshot }) {
  const desktop = desktopBridge();
  const active = !!state.active && !['complete', 'cancelled', 'failed', 'interrupted', 'partial-failure', 'declined'].includes(state.active.state);
  const incoming = state.incoming?.offer.transferId;
  const sender = state.incoming?.peer.name;
  useEffect(() => { void desktop?.setTransferActive(active).catch(() => undefined); }, [desktop, active]);
  useEffect(() => () => { void desktop?.setTransferActive(false).catch(() => undefined); }, [desktop]);
  useEffect(() => { if (incoming) void desktop?.notifyIncoming(`Incoming transfer from ${sender ?? 'a nearby device'} / طلب استلام`).catch(() => undefined); }, [desktop, incoming, sender]);
  return null;
}
