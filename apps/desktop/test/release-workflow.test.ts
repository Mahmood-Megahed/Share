import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

interface Step { name?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown>; if?: string; 'working-directory'?: string; }
interface Workflow { on: { push: { tags: string[] } }; permissions: { contents: string }; jobs: Record<string, { needs?: string[]; 'runs-on': string; steps: Step[] }>; }
const require = createRequire(import.meta.url);
const yaml = require('js-yaml') as { load(text: string): Workflow };
const root = fileURLToPath(new URL('../../../', import.meta.url));
const workflow = (name: string) => yaml.load(readFileSync(join(root, '.github/workflows', name), 'utf8'));
const release = workflow('release.yml');
const steps = (job: string) => release.jobs[job]!.steps;
const named = (job: string, name: string) => steps(job).find((step) => step.name === name)!;

describe('tag-driven release workflow', () => {
  it('parses as YAML with the required tag trigger, permissions, parallel builds and dependent publisher', () => {
    expect(release.on).toEqual({ push: { tags: ['v*'] } });
    expect(release.permissions).toEqual({ contents: 'write' });
    expect(release.jobs['android']!['runs-on']).toBe('ubuntu-latest'); expect(release.jobs['android']!.needs).toBeUndefined();
    expect(release.jobs['windows']!['runs-on']).toBe('windows-latest'); expect(release.jobs['windows']!.needs).toBeUndefined();
    expect(release.jobs['publish-release']!.needs).toEqual(['android', 'windows']); expect(release.jobs['publish-release']!['runs-on']).toBe('ubuntu-latest');
    for (const job of ['android', 'windows']) expect(named(job, 'Verify workspace').run).toBe('npm run check');
  });
  it('reuses the exact signing, bundling, smoke and ASAR verification commands and signing secrets', () => {
    const android = workflow('android-apk.yml').jobs['build']!.steps;
    for (const name of ['Decode release keystore', 'Assemble release APK', 'Sync Android', 'Delete release keystore']) {
      const original = android.find((step) => step.name === name)!;
      const reused = named('android', name);
      expect(reused.run).toBe(original.run); expect(reused.env).toEqual(original.env); expect(reused['working-directory']).toBe(original['working-directory']);
    }
    for (const name of ['Build desktop bundles', 'Smoke test bundled server and client', 'Package portable Windows EXE', 'Verify packaged app resources']) {
      expect(named('windows', name)).toEqual(workflow('windows-exe.yml').jobs['build']!.steps.find((step) => step.name === name));
    }
    expect(named('android', 'Detect release signing').env).toEqual(android.find((step) => step.name === 'Detect release signing')?.env);
    expect(named('android', 'Detect release signing').run).toContain('exit 1');
    expect(named('android', 'Delete release keystore').if).toBe('always()');
  });
  it('downloads artifacts in Actions, verifies both non-empty binaries and publishes all three assets idempotently', () => {
    expect(steps('publish-release').find((step) => step.uses === 'actions/download-artifact@v4')?.with).toEqual({ pattern: 'release-*', 'merge-multiple': true, path: 'release-assets' });
    const verify = named('publish-release', 'Verify binaries and generate combined checksums').run!;
    expect(verify).toContain('test -s "LanShare-${GITHUB_REF_NAME}-release.apk"'); expect(verify).toContain('test -s "LanShare-${GITHUB_REF_NAME}-win-x64.exe"');
    expect(verify).toContain('sha256sum --check SHA256SUMS.txt');
    const publish = named('publish-release', 'Publish GitHub Release').run!;
    expect(publish).toContain('gh release create "$GITHUB_REF_NAME"'); expect(publish).toContain('gh release upload "$GITHUB_REF_NAME"'); expect(publish).toContain('--clobber');
    for (const file of ['LanShare-${GITHUB_REF_NAME}-release.apk', 'LanShare-${GITHUB_REF_NAME}-win-x64.exe', 'SHA256SUMS.txt']) expect(publish).toContain(file);
    for (const file of ['android-apk.yml', 'windows-exe.yml']) expect(workflow(file).on.push).toEqual({ branches: ['main'] });
  });
});

it('keeps Android Kotlin assertion-free with unique imports and unregisters network observers', () => {
  const directory = join(root, 'apps/client/android/app/src');
  const walk = (path: string): string[] => readdirSync(path, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? walk(join(path, entry.name)) : entry.name.endsWith('.kt') ? [join(path, entry.name)] : []);
  for (const path of walk(directory)) {
    const text = readFileSync(path, 'utf8'); expect(text, path).not.toContain('!!');
    const imports = text.split('\n').filter((line) => line.startsWith('import ')); expect(new Set(imports).size, path).toBe(imports.length);
  }
  const ui = readFileSync(join(directory, 'main/java/com/lantern/app/LanternNativeUiPlugin.kt'), 'utf8');
  expect(ui).toContain('unregisterNetworkCallback(networkCallback)'); expect(ui).toContain('unregisterReceiver(hotspotReceiver)'); expect(ui).toContain('networkHandler.removeCallbacks(refreshNetwork)');
  expect(readFileSync(join(root, 'apps/client/android/build.gradle'), 'utf8')).toContain('com.android.tools.build:gradle:9.4.1');
});
