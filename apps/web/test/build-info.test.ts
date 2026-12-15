import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sourceCommit } from '../vite.config';
import { NOTICES_PATH } from '../third-party';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A repository with one commit, outside this checkout. */
function repository(): { dir: string; head: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gitedit-build-info-'));
  dirs.push(dir);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git('add', '-A');
  git('-c', 'user.name=Maria Keller', '-c', 'user.email=maria@example.com', 'commit', '-q', '-m', 'First');
  return { dir, head: git('rev-parse', 'HEAD') };
}

describe('sourceCommit (the commit /build.json and About name, F58)', () => {
  it('takes GITEDIT_SOURCE_COMMIT and refuses anything but a full commit id', () => {
    expect(sourceCommit({ GITEDIT_SOURCE_COMMIT: 'b'.repeat(40) })).toBe('b'.repeat(40));
    expect(() => sourceCommit({ GITEDIT_SOURCE_COMMIT: 'main' })).toThrow(/full commit id/);
  });

  it('otherwise reads a clean checkout, and gives null for one with changes or outside one', () => {
    const { dir, head } = repository();
    expect(sourceCommit({}, dir)).toBe(head);
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    expect(sourceCommit({}, dir)).toBeNull();
    const outside = mkdtempSync(join(tmpdir(), 'gitedit-no-repo-'));
    dirs.push(outside);
    expect(sourceCommit({}, outside)).toBeNull();
  });
});

describe('the third-party notices (F58)', () => {
  it('are written where Help / About links them (WEB_NOTICES_PATH of packages/app/src/dialogs/repo/AboutDialog.tsx)', () => {
    expect(NOTICES_PATH).toBe('/licenses/THIRD-PARTY-NOTICES.txt');
  });
});
