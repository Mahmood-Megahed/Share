import { mkdtemp, open, rmdir, statfs, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { connect } from 'node:net';
import { rankedLanIpv4 } from '../../signaling/src/lan-addresses.js';
import type { SelfCheckInput } from '../../client/src/self-check.js';

export async function checkDownloads(directory: string): Promise<Pick<SelfCheckInput, 'downloadsWritable' | 'freeBytes'>> {
  let temporary: string | undefined;
  let downloadsWritable = false;
  let freeBytes: string | undefined;
  try {
    temporary = await mkdtemp(join(directory, '.lanshare-check-'));
    const path = join(temporary, 'probe');
    const file = await open(path, 'wx', 0o600);
    try { await file.writeFile('LanShare'); await file.sync(); } finally { await file.close(); }
    await unlink(path); await rmdir(temporary); temporary = undefined;
    downloadsWritable = true;
  } catch { /* Return only a generic warning; filesystem errors can contain personal paths. */ }
  finally {
    if (temporary) { await unlink(join(temporary, 'probe')).catch(() => undefined); await rmdir(temporary).catch(() => undefined); }
  }
  try { const info = await statfs(directory, { bigint: true }); freeBytes = (info.bavail * info.bsize).toString(); } catch { /* Storage may be disconnected. */ }
  return { downloadsWritable, ...(freeBytes !== undefined ? { freeBytes } : {}) };
}
async function portReady(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port: 8787 });
    const finish = (ready: boolean) => { socket.destroy(); resolve(ready); };
    socket.setTimeout(1500, () => finish(false));
    socket.once('connect', () => finish(true)); socket.once('error', () => finish(false));
  });
}
export async function runDesktopSelfCheck(downloads: string): Promise<SelfCheckInput> {
  const [storage, ready, health] = await Promise.all([
    checkDownloads(downloads), portReady(),
    fetch('http://127.0.0.1:8787/healthz', { signal: AbortSignal.timeout(3000), redirect: 'error' }).then(async (response) => response.ok && (await response.json() as { status?: string }).status === 'ok').catch(() => false),
  ]);
  return { ...storage, health, portReady: ready, lanIpv4: rankedLanIpv4() };
}
