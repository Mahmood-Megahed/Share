import { useState } from 'react';
import type { Language } from './preferences';
import clientPackage from '../package.json';

export const APP_VERSION = clientPackage.version;
type Comparison = 'newer' | 'up-to-date' | 'error';
function semver(value: string): { core: bigint[]; pre: string[] } | undefined {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/iu.exec(value);
  if (!match) return undefined;
  const pre = match[4]?.split('.') ?? [];
  if (pre.some((part) => /^\d+$/u.test(part) && part.length > 1 && part.startsWith('0'))) return undefined;
  return { core: [BigInt(match[1] ?? '0'), BigInt(match[2] ?? '0'), BigInt(match[3] ?? '0')], pre };
}
export function compareVersions(current: string, latest: string): Comparison {
  const a = semver(current); const b = semver(latest);
  if (!a || !b) return 'error';
  for (let i = 0; i < 3; i++) { if (a.core[i] !== b.core[i]) return (b.core[i] ?? 0n) > (a.core[i] ?? 0n) ? 'newer' : 'up-to-date'; }
  if (!a.pre.length || !b.pre.length) return a.pre.length && !b.pre.length ? 'newer' : 'up-to-date';
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const left = a.pre[i]; const right = b.pre[i];
    if (left === right) continue;
    if (left === undefined || right === undefined) return left === undefined ? 'newer' : 'up-to-date';
    const leftNumeric = /^\d+$/u.test(left); const rightNumeric = /^\d+$/u.test(right);
    const newer = leftNumeric && rightNumeric ? BigInt(right) > BigInt(left) : leftNumeric !== rightNumeric ? leftNumeric : right > left;
    return newer ? 'newer' : 'up-to-date';
  }
  return 'up-to-date';
}
export interface UpdateResult { status: Comparison; version?: string; }
export async function checkForUpdates(current: string, fetcher: typeof fetch = globalThis.fetch): Promise<UpdateResult> {
  try {
    const options: RequestInit = { headers: { Accept: 'application/vnd.github+json' }, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(10_000) };
    const response = await fetcher('https://api.github.com/repos/Mahmood-Megahed/Share/releases/latest', options);
    let version: string | undefined;
    if (response.status === 404) {
      const tagsResponse = await fetcher('https://api.github.com/repos/Mahmood-Megahed/Share/tags?per_page=100', options);
      if (!tagsResponse.ok) return { status: 'error' };
      const tags: unknown = await tagsResponse.json();
      if (!Array.isArray(tags)) return { status: 'error' };
      for (const tag of tags) {
        if (tag && typeof tag.name === 'string' && semver(tag.name) && (!version || compareVersions(version, tag.name) === 'newer')) version = tag.name;
      }
    } else {
      if (!response.ok) return { status: 'error' };
      const release: unknown = await response.json();
      if (release && typeof release === 'object' && 'tag_name' in release && typeof release.tag_name === 'string') version = release.tag_name;
    }
    if (!version) return { status: 'error' };
    const status = compareVersions(current, version);
    return status === 'error' ? { status } : { status, version };
  } catch { return { status: 'error' }; }
}
export function UpdateSettings({ language }: { language: Language }) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<UpdateResult>();
  const ar = language === 'ar';
  return <section><h2 className='settings-subtitle'>{ar ? 'التحديثات' : 'Updates'}</h2><p className='muted settings-empty'>{ar ? 'فحص يدوي فقط عبر GitHub. لا يوجد فحص أو تنزيل تلقائي.' : 'Manual GitHub check only. No background checks or automatic downloads.'}</p><button className='secondary-button' disabled={checking} onClick={() => { setChecking(true); void checkForUpdates(APP_VERSION).then(setResult).finally(() => setChecking(false)); }}>{ar ? 'التحقق من التحديثات' : 'Check for Updates'}</button><p role='status'>{checking ? (ar ? 'جارٍ التحقق…' : 'Checking…') : result?.status === 'error' ? (ar ? 'تعذر التحقق. تحقق من اتصالك وحاول مجددًا.' : 'Could not check for updates. Check your connection and try again.') : result?.status === 'newer' ? <>{ar ? 'إصدار جديد متاح' : 'New version available'}: <bdi dir='ltr' className='bidi-isolate'>{result.version}</bdi></> : result ? (ar ? 'التطبيق محدّث.' : 'LanShare is up to date.') : ''}</p>{result?.status === 'newer' && <a className='quiet-button' href='https://github.com/Mahmood-Megahed/Share/releases/latest' target='_blank' rel='noopener noreferrer' referrerPolicy='no-referrer'>{ar ? 'عرض الإصدار' : 'View release'}</a>}</section>;
}
