import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../src/rate-limit.js';

describe('RateLimiter token bucket', () => {
  it('allows exactly the initial burst and isolates keys', () => {
    const limiter = new RateLimiter(3, 1000);
    expect(Array.from({ length: 4 }, () => limiter.take('a', 100))).toEqual([true, true, true, false]);
    expect(limiter.take('b', 100)).toBe(true);
  });

  it('refills fractional tokens at the configured rate', () => {
    const limiter = new RateLimiter(2, 1000);
    expect(limiter.take('a', 0)).toBe(true);
    expect(limiter.take('a', 0)).toBe(true);
    expect(limiter.take('a', 499)).toBe(false);
    expect(limiter.take('a', 500)).toBe(true);
    expect(limiter.take('a', 999)).toBe(false);
    expect(limiter.take('a', 1000)).toBe(true);
  });

  it('caps stored tokens at capacity after a long idle interval', () => {
    const limiter = new RateLimiter(2, 1000);
    limiter.take('a', 0);
    expect(limiter.take('a', 100000)).toBe(true);
    expect(limiter.take('a', 100000)).toBe(true);
    expect(limiter.take('a', 100000)).toBe(false);
  });

  it('does not refill when the supplied clock moves backwards', () => {
    const limiter = new RateLimiter(1, 1000);
    expect(limiter.take('a', 1000)).toBe(true);
    expect(limiter.take('a', 999)).toBe(false);
    expect(limiter.take('a', 999)).toBe(false);
  });

  it('bounds key growth, preserves active buckets and frees stale entries via sweep', () => {
    const limiter = new RateLimiter(1, 1000, 2);
    expect(limiter.take('a', 0)).toBe(true);
    expect(limiter.take('b', 0)).toBe(true);
    expect(limiter.take('c', 0)).toBe(false);
    limiter.sweep(2000);
    expect(limiter.take('c', 2000)).toBe(false);
    expect(limiter.take('b', 2000)).toBe(true);
    limiter.sweep(2001);
    expect(limiter.take('c', 2001)).toBe(true);
    expect(limiter.take('b', 2001)).toBe(false);
    expect(limiter.take('d', 2001)).toBe(false);
  });
});
