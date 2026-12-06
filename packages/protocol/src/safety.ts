const utf8 = new TextEncoder();

export function safeRelativePath(value: string): string {
  if (typeof value !== 'string' || value.length > 4096 || /[\uD800-\uDFFF]/u.test(value)) throw new Error('Unsafe relative path');
  const path = value.normalize('NFC');
  if (!path || utf8.encode(path).byteLength > 1024 || /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\\:<>"|?*\u2044\u2215\u29f8\uff0f\uff3c]/u.test(path)) throw new Error('Unsafe relative path');
  const parts = path.split('/');
  if (parts.length > 32 || parts.some((part) => !part || part === '.' || part === '..' || /[. ]$/u.test(part) || part.length > 180 || utf8.encode(part).byteLength > 255 || /^(CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:[ .]|$)/iu.test(part))) throw new Error('Unsafe path component');
  return path;
}

export function safeHttpLink(text: string): string | undefined {
  const value = text.trim();
  if (!/^https?:\/\//iu.test(value) || /[\p{Cc}\p{Z}\u202a-\u202e\u2066-\u2069\\]/u.test(value)) return undefined;
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !!url.hostname && !url.username && !url.password ? url.href : undefined; } catch { return undefined; }
}
