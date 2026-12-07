import { useEffect, useRef, useState } from 'react';
import type { ClientModel, ClientSnapshot, TransferHistoryEntry } from './runtime';
import type { Language } from './preferences';

export interface GuestReceiveFile { name: string; size: number; receivedBytes: number; sha256?: string; savedPath?: string; }
export interface GuestReceiveOffer {
  offerId: string; senderLabel: string; totalBytes: number; receivedBytes: number;
  state: 'pending' | 'approved' | 'uploading' | 'completed' | 'declined' | 'failed'; files: GuestReceiveFile[];
  insufficientStorage?: boolean; requiredBytes?: string; availableBytes?: string;
}
interface ReceiveSession { token: string; ownerSecret: string; url: string; expiresAt: number; base: string; }
export function guestReceiveBase(serverUrl: string): string {
  if (!serverUrl) return '';
  const url = new URL(serverUrl); url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  return url.origin;
}
function historyEntry(session: ReceiveSession, offer: GuestReceiveOffer, peerName: string): TransferHistoryEntry {
  return { id: `guest-${session.token}-${offer.offerId}`, direction: 'receive', peerName: offer.senderLabel || peerName,
    fileCount: offer.files.length, folderCount: 0, primaryName: offer.files[0]?.name ?? '', totalBytes: String(offer.totalBytes), status: 'complete', verified: true, timestamp: Date.now(), transport: 'LAN HTTP',
    files: offer.files.map((file) => ({ path: file.name, size: String(file.size) })), savedPaths: offer.files.flatMap((file) => file.savedPath ? [file.savedPath] : []) };
}
export function useGuestReceive(state: ClientSnapshot, runtime: ClientModel, language: Language, guestLabel: string) {
  const [capable, setCapable] = useState(false);
  const [session, setSession] = useState<ReceiveSession>();
  const [offers, setOffers] = useState<GuestReceiveOffer[]>([]);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const recorded = useRef(new Set<string>());
  const creating = useRef(false);
  const alive = useRef(true);
  const base = guestReceiveBase(state.serverUrl);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    setCapable(false);
    if (state.status !== 'online' || state.connectionRoute !== 'lan') return;
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 5000);
    void fetch(`${base}/healthz`, { cache: 'no-store', signal: controller.signal }).then(async (response) => {
      if (!response.ok) return;
      const value = await response.json() as { guestReceive?: unknown };
      if (!controller.signal.aborted) setCapable(value.guestReceive === true);
    }).catch(() => undefined).finally(() => clearTimeout(timer));
    return () => { controller.abort(); clearTimeout(timer); };
  }, [base, state.status, state.connectionRoute]);
  async function ownerRequest(active: ReceiveSession, suffix: string, method = 'GET', body?: unknown, signal?: AbortSignal) {
    return fetch(`${active.base}/api/guest-receive/${active.token}${suffix}`, { method, cache: 'no-store', headers: { 'X-LanShare-Owner': active.ownerSecret, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(signal ? { signal } : {}) });
  }
  useEffect(() => {
    if (!session) return;
    const active = session; let disposed = false, polling = false;
    const controller = new AbortController();
    const poll = async () => {
      setNow(Date.now());
      if (Date.now() >= active.expiresAt) { controller.abort(); setSession(undefined); setOffers([]); return; }
      if (polling) return; polling = true;
      try {
        const response = await ownerRequest(active, '/status', 'GET', undefined, controller.signal);
        if (disposed) return;
        if (response.status === 404) { setSession(undefined); setOffers([]); return; }
        if (!response.ok) throw new Error('Receive status unavailable');
        const value = await response.json() as { offers: GuestReceiveOffer[] };
        if (disposed) return;
        setOffers(value.offers); setError(false);
        for (const offer of value.offers) {
          const id = `${active.token}-${offer.offerId}`;
          if (offer.state === 'completed' && !recorded.current.has(id)) { runtime.recordGuestReceive?.(historyEntry(active, offer, guestLabel)); recorded.current.add(id); }
        }
      } catch { if (!disposed) setError(true); } finally { polling = false; }
    };
    void poll(); const timer = setInterval(() => { void poll(); }, 1000);
    return () => { disposed = true; controller.abort(); clearInterval(timer); };
  }, [session, runtime, guestLabel]);
  async function start() {
    if (session || creating.current || !capable) return;
    creating.current = true; setBusy(true); setError(false);
    try {
      const response = await fetch(`${base}/api/guest-receive`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ language }) });
      if (!response.ok) throw new Error('Receive unavailable');
      const next = { ...await response.json() as Omit<ReceiveSession, 'base'>, base };
      if (alive.current) { setNow(Date.now()); setSession(next); setOffers([]); }
    } catch { if (alive.current) setError(true); } finally { creating.current = false; if (alive.current) setBusy(false); }
  }
  async function stop() {
    if (!session) return;
    setBusy(true); setError(false);
    try { const response = await ownerRequest(session, '', 'DELETE'); if (!response.ok && response.status !== 404) throw new Error('Stop failed'); setSession(undefined); setOffers([]); }
    catch { setError(true); } finally { setBusy(false); }
  }
  async function decide(offerId: string, accept: boolean) {
    if (!session || busy) return;
    setBusy(true); setError(false);
    try {
      const response = await ownerRequest(session, `/offers/${offerId}/decision`, 'POST', { accept });
      if (response.status === 507) { setOffers((current) => current.map((offer) => offer.offerId === offerId ? { ...offer, insufficientStorage: true } : offer)); return; }
      if (!response.ok) throw new Error('Decision failed');
      setOffers((current) => current.map((offer) => offer.offerId === offerId ? { ...offer, state: accept ? 'approved' : 'declined' } : offer));
    } catch { setError(true); } finally { setBusy(false); }
  }
  return { capable, session, offers, error, busy, seconds: Math.max(0, Math.ceil(((session?.expiresAt ?? now) - now) / 1000)), start, stop, decide };
}
