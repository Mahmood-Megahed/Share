import { Transform } from 'node:stream';

export class BytePacer {
  private availableAt = 0;
  constructor(readonly bytesPerSecond: number) {}
  delay(bytes: number): number {
    const now = performance.now();
    this.availableAt = Math.max(now, this.availableAt) + bytes * 1000 / this.bytesPerSecond;
    return Math.max(0, this.availableAt - now);
  }
}
export function pacingTransform(bytesPerSecond: number, shared?: BytePacer): Transform | undefined {
  if (!bytesPerSecond) return undefined;
  const pacer = shared ?? new BytePacer(bytesPerSecond);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Transform({ highWaterMark: 256 * 1024,
    transform(chunk: Buffer, _encoding, callback) {
      timer = setTimeout(() => { timer = undefined; callback(null, chunk); }, pacer.delay(chunk.length));
    },
    destroy(error, callback) { clearTimeout(timer); timer = undefined; callback(error); },
  });
}
export function transferRate(value: unknown): number {
  return value === 10_000_000 || value === 25_000_000 ? value : 0;
}
