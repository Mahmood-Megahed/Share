import { readPreference, savePreference } from './preferences';
import { nativeAndroid } from './server-url';
export function soundEffectsEnabled(android = nativeAndroid()): boolean { const saved = readPreference('soundEffects'); return saved === null ? !android : saved !== 'false'; }
export function saveSoundEffects(enabled: boolean): void { savePreference('soundEffects', String(enabled)); }
export async function completionFeedback(android: boolean, haptic?: () => Promise<void>): Promise<void> {
  if (!soundEffectsEnabled(android)) return;
  if (!android) { await playChime('complete'); return; }
  try { if (haptic) { await haptic(); return; } } catch { /* Fall back when native feedback is unavailable. */ }
  try { navigator.vibrate?.(25); } catch { /* Haptics are optional. */ }
}
export async function playChime(kind: 'offer' | 'complete'): Promise<void> {
  if (!soundEffectsEnabled() || typeof globalThis.AudioContext !== 'function') return;
  let context: AudioContext | undefined;
  try {
    context = new AudioContext();
    if (context.state !== 'running') return;
    const start = context.currentTime;
    const frequencies = kind === 'offer' ? [523.25, 659.25] : [659.25, 783.99];
    for (const [index, frequency] of frequencies.entries()) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const at = start + index * 0.09;
      oscillator.type = 'sine'; oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(0.035, at + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.17);
      oscillator.connect(gain); gain.connect(context.destination);
      oscillator.start(at); oscillator.stop(at + 0.18);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 320));
  } catch { /* Audio policies must never interrupt transfers. */ }
  finally { try { await context?.close(); } catch { /* Already closed. */ } }
}
