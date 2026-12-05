/// <reference types="node" />
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { conflictMarkerSize, parseCheckAttr } from '@gitedit/git';
import { attributesFilesOf, conflictMarkerSizesFromAttributes } from '../src/services/mock/attributes';

/**
 * The mock services' `conflict-marker-size` (what the desktop host asks git for, FR-GIT-07) against `git check-attr`
 * on the same `.gitattributes` files, in a throwaway repository with no global or system config.
 */

const FILES: Readonly<Record<string, string>> = {
  '.gitattributes': [
    '# The pages',
    '*.md conflict-marker-size=12',
    '/top.md -conflict-marker-size',
    'docs/**/deep.md conflict-marker-size=20',
    '*.txt conflict-marker-size',
    'notes/ conflict-marker-size=30',
    '  indented.md   text   conflict-marker-size=+9  ',
    'crlf.md conflict-marker-size=15\r',
    '',
  ].join('\n'),
  'docs/.gitattributes': 'guide.md conflict-marker-size=40\nskip*.md !conflict-marker-size\n[ab].md conflict-marker-size=3\n[!ab]?.md conflict-marker-size=5\n',
  'docs/sub/.gitattributes': '*.md conflict-marker-size=abc\nlast.md conflict-marker-size=8 conflict-marker-size=0\n',
};

const PATHS = [
  'top.md',
  'a.md',
  'indented.md',
  'crlf.md',
  'docs/guide.md',
  'docs/a.md',
  'docs/c.md',
  'docs/cd.md',
  'docs/skip-me.md',
  'docs/sub/x.md',
  'docs/sub/deep.md',
  'docs/sub/last.md',
  'docs/x/y/deep.md',
  'docs/x/guide.md',
  'notes.txt',
  'notes/page.md',
  'docs/sub/notes.txt',
  'img.png',
];

let dir = '';
const env = () => ({ ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), LANGUAGE: 'C', LC_ALL: 'C' });

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'ga-')));
  await writeFile(join(dir, 'gitconfig'), '');
  execFileSync('git', ['init', '-q', 'repo'], { cwd: dir, env: env(), stdio: 'ignore' });
  for (const [path, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(dir, 'repo', path)), { recursive: true });
    await writeFile(join(dir, 'repo', path), text);
  }
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('mock conflict-marker-size from .gitattributes', () => {
  it('gives what git check-attr gives for every path', () => {
    const out = execFileSync('git', ['check-attr', '--stdin', '-z', 'conflict-marker-size'], {
      cwd: join(dir, 'repo'),
      env: env(),
      input: PATHS.map((p) => `${p}\0`).join(''),
    });
    const fromGit = new Map(
      parseCheckAttr(out).flatMap((r) => (conflictMarkerSize(r.value) === null ? [] : [[r.path, conflictMarkerSize(r.value)!] as const])),
    );
    const read = (p: string) => FILES[p] ?? null;
    expect(Object.fromEntries(conflictMarkerSizesFromAttributes(PATHS, read))).toEqual(Object.fromEntries(fromGit));
    // The table the mock repositories rely on, spelled out.
    expect(fromGit.get('docs/guide.md')).toBe(40);
    expect(fromGit.get('docs/x/y/deep.md')).toBe(20);
    expect(fromGit.has('top.md')).toBe(true);
    expect(fromGit.has('img.png')).toBe(false);
  });

  it('names the attributes files of the folders above each path', () => {
    expect(attributesFilesOf(['docs/sub/x.md', 'docs/a.md', 'top.md'])).toEqual(['.gitattributes', 'docs/.gitattributes', 'docs/sub/.gitattributes']);
  });
});
