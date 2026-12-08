// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildManifest } from '@lantern/transfer-core';
import type * as LanStream from '../src/lan-stream';
import { receiveLanHttp, type LanStreamOffer } from '../src/lan-stream';
import { ClientRuntime, type ClientSnapshot } from '../src/runtime';

vi.mock('../src/lan-stream', async (original) => ({ ...await original<typeof LanStream>(), receiveLanHttp: vi.fn() }));
const peer = { id: '12345678-1234-4123-8123-123456789012', name: 'Laptop', type: 'laptop' as const, os: 'Windows', trusted: true };
const manifest = buildManifest([{ kind: 'file', fileIndex: 0, path: 'file.txt', size: '5', mime: 'text/plain' }]);
const offer: LanStreamOffer = { version: 1, type: 'lan-stream.offer', from: peer.id, sessionId: '22345678-1234-4123-8123-123456789012', transferId: '32345678-1234-4123-8123-123456789012', token: 'a'.repeat(32), urls: [`http://127.0.0.1:8787/api/lan-stream/${'a'.repeat(32)}`], entries: [...manifest.entries], manifestHash: manifest.hash };
const runtimes: ClientRuntime[] = [];
beforeEach(() => { localStorage.clear(); vi.mocked(receiveLanHttp).mockReset(); });
afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.stop(); vi.restoreAllMocks(); });
it.each([{ size: '100000000', limit: '100', automatic: true }, { size: '100000001', limit: '100', automatic: false }, { size: '500000000', limit: '500', automatic: true }, { size: '500000001', limit: '500', automatic: false }, { size: '9000000000', limit: 'unlimited', automatic: true }])('applies the trusted size cap at $size bytes with limit $limit', async ({ size, limit, automatic }) => {
  localStorage.setItem('lantern.autoAcceptSizeLimit', limit);
  const runtime = new ClientRuntime(); runtimes.push(runtime);
  Object.assign(runtime, { client: { stop: () => {}, closeSession: () => {} }, endpoint: 'ws://127.0.0.1:8787/ws', snapshot: { ...runtime.getSnapshot(), devices: [peer], connectionMode: 'lan', connectionRoute: 'lan' } satisfies ClientSnapshot });
  runtime.setAutoAcceptTrusted(true); runtime.setDeviceTrusted(peer.id, true);
  const large = buildManifest([{ kind: 'file', fileIndex: 0, path: 'large.bin', size, mime: 'application/octet-stream' }]);
  let answer: false | number[] | undefined;
  vi.mocked(receiveLanHttp).mockImplementation(async (_client, _offer, _manifest, _endpoint, _signal, consent) => { answer = await consent(); });
  const receiving = (runtime as unknown as { receiveHttp(offer: LanStreamOffer): Promise<void> }).receiveHttp({ ...offer, entries: [...large.entries], manifestHash: large.hash });
  if (automatic) { await receiving; expect(answer).toEqual([0]); expect(runtime.getSnapshot().active?.autoAccepted).toBe(true); }
  else { await vi.waitFor(() => expect(runtime.getSnapshot().incoming?.peer.id).toBe(peer.id)); runtime.decline(); await receiving; expect(answer).toBe(false); }
});
describe('HTTP auto-accept uses the saved LAN identity policy', () => {
  it.each(['saved', 'unknown', 'cloud-mode', 'cloud-route', 'revoked', 'revoked-during-prepare'] as const)('handles %s without bypassing consent', async (scenario) => {
    const runtime = new ClientRuntime(); runtimes.push(runtime);
    Object.assign(runtime, { client: { stop: () => {}, closeSession: () => {} }, endpoint: 'ws://127.0.0.1:8787/ws', snapshot: { ...runtime.getSnapshot(), devices: [peer], connectionMode: scenario === 'cloud-mode' ? 'cloud' : 'auto', connectionRoute: scenario === 'cloud-route' ? 'cloud' : 'lan' } satisfies ClientSnapshot });
    runtime.setAutoAcceptTrusted(true);
    if (scenario !== 'unknown') runtime.setDeviceTrusted(peer.id, true);
    if (scenario === 'revoked') runtime.setDeviceTrusted(peer.id, false);
    if (scenario === 'revoked-during-prepare') Object.assign(runtime, { beginNativeService: async () => { runtime.setDeviceTrusted(peer.id, false); } });
    let answer: false | number[] | undefined;
    vi.mocked(receiveLanHttp).mockImplementation(async (_client, _offer, _manifest, _endpoint, _signal, consent) => { answer = await consent(); });
    const receiving = (runtime as unknown as { receiveHttp(offer: LanStreamOffer): Promise<void> }).receiveHttp(offer);
    if (scenario === 'saved') {
      await receiving; expect(answer).toEqual([0]); expect(runtime.getSnapshot().active?.autoAccepted).toBe(true);
    } else {
      await vi.waitFor(() => expect(runtime.getSnapshot().incoming?.peer.id).toBe(peer.id));
      runtime.decline(); await receiving; expect(answer).toBe(false); expect(runtime.getSnapshot().active?.autoAccepted).not.toBe(true);
    }
  });
});

it('accepting with inline trust persists the identity and automatically accepts the next HTTP offer', async () => {
  const runtime = new ClientRuntime(); runtimes.push(runtime);
  Object.assign(runtime, { client: { stop: () => {}, closeSession: () => {} }, endpoint: 'ws://127.0.0.1:8787/ws', snapshot: { ...runtime.getSnapshot(), devices: [peer], connectionMode: 'lan', connectionRoute: 'lan' } satisfies ClientSnapshot });
  const answers: Array<false | number[]> = [];
  vi.mocked(receiveLanHttp).mockImplementation(async (_client, _offer, _manifest, _endpoint, _signal, consent, _progress, complete) => {
    const answer = await consent(); answers.push(answer); if (answer !== false) complete([]);
  });
  const internal = runtime as unknown as { receiveHttp(offer: LanStreamOffer): Promise<void> };
  const receiving = internal.receiveHttp(offer);
  await vi.waitFor(() => expect(runtime.getSnapshot().incoming?.peer.id).toBe(peer.id));
  expect(runtime.getSnapshot().trustedDevices).toEqual([]);
  await runtime.accept([0], true); await receiving;
  const restored = new ClientRuntime(); runtimes.push(restored);
  expect(restored.getSnapshot().trustedDevices?.map((device) => device.deviceId)).toEqual([peer.id]);
  await internal.receiveHttp({ ...offer, sessionId: '42345678-1234-4123-8123-123456789012', transferId: '52345678-1234-4123-8123-123456789012' });
  expect(answers).toEqual([[0], [0]]); expect(runtime.getSnapshot().incoming).toBeNull(); expect(runtime.getSnapshot().active?.autoAccepted).toBe(true);
});
