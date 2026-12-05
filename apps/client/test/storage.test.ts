import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

describe('browser download staging directory', () => {
  it('uses the receiver staging prefix recognized by the ZIP download worker', async () => {
    const storageSource = await readFile(new URL('../src/storage.ts', import.meta.url), 'utf8');
    const workerSource = await readFile(new URL('../public/download-worker.js', import.meta.url), 'utf8');
    expect(storageSource).toContain('this.rootName = `LanShare-${offer.transferId}`');
    expect(workerSource).toContain('(?:LanShare|Lantern)-');
  });
});
