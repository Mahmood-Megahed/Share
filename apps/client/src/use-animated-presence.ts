import { useEffect, useState } from 'react';

export function useAnimatedPresence(open: boolean, duration = 220) {
  const [present, setPresent] = useState(open);
  const [phase, setPhase] = useState<'enter' | 'exit'>(open ? 'enter' : 'exit');
  useEffect(() => {
    if (open) {
      setPresent(true);
      setPhase('enter');
      return;
    }
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const unavailable = navigator.userAgent.includes('jsdom') || !('onanimationend' in window);
    if (reduced || unavailable) {
      setPresent(false);
      return;
    }
    setPhase('exit');
    const timer = window.setTimeout(() => setPresent(false), duration);
    return () => window.clearTimeout(timer);
  }, [open, duration]);
  return { present, phase };
}
