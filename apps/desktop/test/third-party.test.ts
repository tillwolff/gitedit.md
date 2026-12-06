import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WEBAPP_LICENCE_FILES } from '@gitedit/drawio/webapp';
// @ts-expect-error -- a plain ES module of the build scripts, without types
import { licenceFiles, mitNotice, moduleIdsOf, packageDirOf, sourceMapSources, thirdPartyNotices } from '../scripts/third-party.mjs';

/**
 * The build's third-party notices (dist/licenses/THIRD-PARTY-NOTICES.txt): every package in any bundle with its licence
 * texts, and a failing build for a package that has none (MIT, BSD, ISC and Apache-2.0 ask for their notice in every copy).
 */
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gitedit-notices-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function pkg(name: string, files: Record<string, string>, license = 'MIT') {
  const at = join(dir, 'node_modules', name);
  await mkdir(join(at, 'dist'), { recursive: true });
  await writeFile(join(at, 'package.json'), JSON.stringify({ name, version: '1.2.3', license }));
  for (const [file, text] of Object.entries(files)) {
    await mkdir(join(at, file, '..'), { recursive: true });
    await writeFile(join(at, file), text);
  }
  return at;
}

describe('packageDirOf', () => {
  it('maps a module to its package folder, scoped or not, through pnpm folders and query strings', () => {
    expect(packageDirOf('/r/node_modules/.pnpm/a@1/node_modules/a/dist/x.js')).toBe('/r/node_modules/.pnpm/a@1/node_modules/a');
    expect(packageDirOf('/r/node_modules/@s/b/lib/y.js?worker')).toBe('/r/node_modules/@s/b');
    expect(packageDirOf('\0/r/node_modules/c/index.js')).toBe('/r/node_modules/c');
  });

  it('skips our own sources and pnpm internals', () => {
    expect(packageDirOf('/r/packages/app/src/main.tsx')).toBeNull();
    expect(packageDirOf('/r/node_modules/.vite/deps/x.js')).toBeNull();
  });
});

describe('moduleIdsOf', () => {
  it('reads the module ids of the chunks of one or several build results', () => {
    const result = { output: [{ type: 'chunk', moduleIds: ['/a.js'] }, { type: 'asset' }] };
    expect(moduleIdsOf(result)).toEqual(['/a.js']);
    expect(moduleIdsOf([result, [result]].flat())).toEqual(['/a.js', '/a.js']);
  });
});

describe('licenceFiles', () => {
  it('finds LICENSE, NOTICE, MIT-License.txt, OFL and a licenses/ folder', async () => {
    const at = await pkg('a', { LICENSE: 'l', NOTICE: 'n', 'MIT-License.txt': 'm', 'OFL.txt': 'o', 'licenses/x.txt': 'x', 'README.md': 'r' });
    expect(await licenceFiles(at)).toEqual(['LICENSE', 'MIT-License.txt', 'NOTICE', 'OFL.txt', 'licenses/x.txt']);
  });

  it('takes no source files for licence files (notice.js, third-party.d.ts), but LICENSE-MIT, NOTICE.md and THIRD-PARTY-LICENSE', async () => {
    const at = await pkg('b', {
      'LICENSE-MIT': 'l',
      'NOTICE.md': 'n',
      'THIRD-PARTY-LICENSE': 't',
      'notice.js': 'export {}',
      'noticeHandler.js': 'export {}',
      'third-party.d.ts': 'export {}',
      'License.ts': 'export {}',
    });
    expect(await licenceFiles(at)).toEqual(['LICENSE-MIT', 'NOTICE.md', 'THIRD-PARTY-LICENSE']);
  });
});

describe('sourceMapSources', () => {
  it('resolves the sources of every map, and node_modules paths that are off from the workspace root', async () => {
    const real = await pkg('real', { LICENSE: 'MIT' });
    await mkdir(join(dir, 'dist/assets'), { recursive: true });
    await mkdir(join(dir, 'dist/skip'), { recursive: true });
    // One folder too few: what Vite writes into the maps of its workers.
    await writeFile(join(dir, 'dist/assets/w.js.map'), JSON.stringify({ sources: ['../node_modules/real/dist/i.js', '../../src/own.ts'] }));
    await writeFile(join(dir, 'dist/skip/s.js.map'), JSON.stringify({ sources: ['../../node_modules/skipped/i.js'] }));
    const sources = await sourceMapSources(join(dir, 'dist'), ['skip'], dir);
    expect(sources).toEqual([join(real, 'dist/i.js'), join(dir, 'src/own.ts')]);
  });
});

describe('thirdPartyNotices', () => {
  it('writes one section per package with its licence texts, sorted, and skips our own packages', async () => {
    const b = await pkg('b', { LICENSE: 'B licence' });
    const a = await pkg('@s/a', { 'LICENSE.md': 'A licence', NOTICE: 'A notice' }, 'Apache-2.0');
    const own = await pkg('@gitedit/ui', {});
    const { text, packages, missing } = await thirdPartyNotices([join(b, 'i.js'), join(a, 'dist/x.js'), join(a, 'y.js'), join(own, 'z.ts')]);
    expect(missing).toEqual([]);
    expect(packages).toEqual(['@s/a@1.2.3', 'b@1.2.3']);
    expect(text.indexOf('@s/a 1.2.3 (Apache-2.0)')).toBeLessThan(text.indexOf('b 1.2.3 (MIT)'));
    expect(text).toContain('A licence\n\nA notice');
    expect(text).not.toContain('@gitedit/ui');
  });

  it('reports packages without a licence text (the build fails on them) unless a notice is given by hand', async () => {
    const bare = await pkg('bare', { 'README.md': 'MIT' });
    const other = await pkg('other', {});
    const { text, missing } = await thirdPartyNotices([join(bare, 'i.js'), join(other, 'i.js')], { fallback: { bare: mitNotice('Copyright (c) Someone') } });
    expect(missing).toEqual(['other@1.2.3 (MIT)']);
    expect(text).toContain('bare 1.2.3 (MIT)');
    expect(text).toContain('Copyright (c) Someone');
    expect(text).toContain('Permission is hereby granted, free of charge');
  });

  it('reports a bundled path whose package cannot be found instead of leaving it out', async () => {
    const { missing } = await thirdPartyNotices([join(dir, 'node_modules/gone/i.js')]);
    // Package folders are named with "/" on every OS (packageDirOf), also on Windows.
    expect(missing).toEqual([`${join(dir, 'node_modules/gone').split(sep).join('/')} (no package.json)`]);
  });

  it('adds extra package folders, such as fonts that CSS brings in', async () => {
    const font = await pkg('font', { LICENSE: 'SIL Open Font License' }, 'OFL-1.1');
    const { text } = await thirdPartyNotices([], { extra: [font] });
    expect(text).toContain('font 1.2.3 (OFL-1.1)\n');
    expect(text).toContain('SIL Open Font License');
  });
});

describe('thirdPartyNotices: only', () => {
  it("replaces a package's licence files with the given text", async () => {
    const at = await pkg('big', { 'LICENSE.md': 'own licence\n# Licenses of bundled dependencies\nmany more' });
    const { text, missing } = await thirdPartyNotices([], { extra: [at], only: { big: 'own licence' } });
    expect(missing).toEqual([]);
    expect(text).toContain('own licence');
    expect(text).not.toContain('many more');
  });
});

describe('build/THIRD-PARTY-NOTICES-HEADER.txt: libavoid (LGPL-2.1)', () => {
  const header = () => readFile(new URL('../build/THIRD-PARTY-NOTICES-HEADER.txt', import.meta.url), 'utf8');

  it('names where libavoid is, where its source code is, and how to build the app with your own', async () => {
    const text = await header();
    expect(text).toContain('GNU Lesser General Public License, version 2.1');
    expect(text).toContain('js/extensions.min.js');
    expect(text).toContain('https://github.com/mjwybrow/adaptagrams');
    expect(text).toContain('src/main/webapp/js/libavoid-js');
    expect(text).toContain('https://github.com/tillwolff/gitedit.md');
    expect(text).toContain('GITEDIT_LIBAVOID');
    // Regression: the notice said users could replace a separate libavoid file in the installed app, but draw.io loads
    // libavoid from its extensions bundle and the app's fuses refuse a changed app.asar.
    expect(text).not.toMatch(/separate library file/);
    expect(text).toContain('the installed app refuses changed files');
  });

  it('lists the licence files the build copies next to the app', async () => {
    const text = await header();
    for (const rel of WEBAPP_LICENCE_FILES) expect(text).toContain(`drawio/${rel}`);
    expect(text).toContain('LICENSE.txt');
  });
});
