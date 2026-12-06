export interface WakeMonitor { on(event: 'resume' | 'unlock-screen', listener: () => void): unknown; removeListener(event: 'resume' | 'unlock-screen', listener: () => void): unknown; }
export function watchWake(monitor: WakeMonitor, refresh: () => unknown, notify: () => void, failed: (error: unknown) => void = () => {}, debounceMs = 500): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const wake = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { void Promise.resolve().then(refresh).then(() => { if (!disposed) notify(); }).catch(failed); }, debounceMs);
    timer.unref();
  };
  monitor.on('resume', wake); monitor.on('unlock-screen', wake);
  return () => { disposed = true; clearTimeout(timer); monitor.removeListener('resume', wake); monitor.removeListener('unlock-screen', wake); };
}
