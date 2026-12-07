export function looseBatchFolder(paths: readonly string[], enabled = true, now = new Date()): string | undefined {
  if (!enabled || paths.length < 5 || paths.some((path) => /[/\\]/u.test(path))) return undefined;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `LanShare-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}`;
}
