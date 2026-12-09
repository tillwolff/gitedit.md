import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Module names that only differ in letter case or extension (`ReadFind.tsx` next to `readFind.ts`) resolve to the same
 * file on Windows' and macOS' case-insensitive file systems: `import './ReadFind'` then gets the `.ts` one, and the
 * build and every test that renders it break there, while Linux (CI, the cloud) passes (F49, PR 89).
 */

const ROOT = join(import.meta.dirname, '..', '..');
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const SKIP = new Set(['node_modules', 'dist', 'vendor', 'release', 'test-results', 'playwright-report', '.turbo']);

/** Every folder under `dir` with the source modules in it, by the import name they answer to (no extension, lower case). */
function clashes(dir: string, out: string[]): void {
  const byName = new Map<string, string[]>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
    if (entry.isDirectory()) clashes(join(dir, entry.name), out);
    else if (SOURCE.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      const key = entry.name.replace(SOURCE, '').toLowerCase();
      byName.set(key, [...(byName.get(key) ?? []), entry.name]);
    }
  }
  for (const names of byName.values()) if (names.length > 1) out.push(`${relative(ROOT, dir).replaceAll('\\', '/')}: ${names.sort().join(', ')}`);
}

describe('module names', () => {
  it('no two modules in a folder answer to the same import on a case-insensitive file system', () => {
    const found: string[] = [];
    for (const top of ['packages', 'apps', 'scripts', 'tools']) clashes(join(ROOT, top), found);
    expect(found).toEqual([]);
  });
});
