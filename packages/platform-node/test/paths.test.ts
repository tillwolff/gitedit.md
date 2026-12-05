import { execFileSync } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalHostKey } from '../src/index';
import { isWindows, linkDir, tempDir } from './helpers';

/** The Windows 8.3 short form of an existing folder (equal to the input when the volume creates no short names). */
function shortPathOf(dir: string): string {
  const script = `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${dir.replace(/'/g, "''")}').ShortPath`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true }).trim();
}

describe('canonicalHostKey (NFR-07 grants)', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  it.runIf(isWindows)('gives an 8.3 short name and the long name one key, also for paths that do not exist yet', async () => {
    const t = await tempDir();
    cleanups.push(t.cleanup);
    const long = nodePath.join(t.dir, 'A Long Repository Folder');
    await fsp.mkdir(long);
    const short = shortPathOf(long);
    expect(canonicalHostKey(short)).toBe(canonicalHostKey(long));
    expect(canonicalHostKey(nodePath.join(short, 'new', 'clone'))).toBe(canonicalHostKey(nodePath.join(long, 'new', 'clone')));
    expect(canonicalHostKey(long.toUpperCase())).toBe(canonicalHostKey(long));
  });

  it('resolves links and relative segments, and keeps a key for paths with no existing ancestor', async () => {
    const t = await tempDir();
    cleanups.push(t.cleanup);
    const target = nodePath.join(t.dir, 'target');
    await fsp.mkdir(target);
    const link = nodePath.join(t.dir, 'link');
    await linkDir(target, link);
    expect(canonicalHostKey(link)).toBe(canonicalHostKey(target));
    expect(canonicalHostKey(nodePath.join(target, 'x', '..'))).toBe(canonicalHostKey(target));
    const missing = isWindows ? 'Q:\\gitedit-missing\\a' : '/gitedit-missing/a';
    expect(canonicalHostKey(missing)).toBe(isWindows ? missing.toLowerCase() : missing);
  });
});
