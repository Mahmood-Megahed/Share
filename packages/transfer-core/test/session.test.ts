import { describe, expect, it } from 'vitest';
import { sanitizeTransportError } from '../src/session.js';

describe('transport diagnostics privacy', () => {
  it('retains the WebRTC failure and nested cause while removing endpoint credentials and tokens', () => {
    const reason = sanitizeTransportError(new Error('Could not create WebRTC', { cause: new Error(`Blocked https://example.com/?token=private token=${'s'.repeat(43)}\nsecret=hidden`) }));
    expect(reason).toContain('Could not create WebRTC'); expect(reason).toContain('Blocked');
    expect(reason).not.toMatch(/example\.com|private|ssss|hidden|\n/u);
  });

  it('bounds a diagnostic and handles non-error failures without stringifying arbitrary objects', () => {
    expect(sanitizeTransportError(new Error('x '.repeat(1000)))).toHaveLength(500);
    expect(sanitizeTransportError({ token: 'private' })).toBe('Unknown transport error');
  });
});
