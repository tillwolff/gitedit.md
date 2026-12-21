import { describe, expect, it } from 'vitest';
import { packageJsonFor, planRelease, releaseBody, releaseNotesFor, releaseSection, releaseTarget, updateInfoVersion } from '../lib/release-commit.mjs';
import { appLockChanged, isAppInput, readChanges } from '../lib/changes.mjs';
import { updateInfoWithFile } from '../lib/update-info.mjs';
import { fragmentGroups, parseReleaseNotes } from '../../packages/markdown/src/release-notes.ts';

const notes = '# Release notes\n\n## Next\n\n## 0.10.1 (2026-10-20)\n\n### Fixed\n\n- Fixed a thing.\n';
const groups = fragmentGroups({
  'z.fixed.md': 'Last fix.',
  'search.new.md': 'Search **all** pages.',
  'a.fixed.md': 'First fix,\r\n  continued.',
});
const base = { notes, packageVersion: '0.10.1', published: '0.10.1', groups, appChanged: true };

describe('release fragments (#187)', () => {
  it('validates every pending file in the actual checkout', async () => {
    const changes = await readChanges();
    expect(changes.groups.flatMap((group) => group.items)).toHaveLength(changes.names.length);
  });
  it('groups files deterministically, folds line wraps and keeps inline Markdown', () => {
    expect(releaseBody(groups)).toBe('### New\n\n- Search **all** pages.\n\n### Fixed\n\n- First fix, continued.\n- Last fix.');
    const result = releaseNotesFor(notes, '0.11.0', '2026-12-05', groups);
    expect(parseReleaseNotes(result).map((r) => r.version)).toEqual([null, '0.11.0', '0.10.1']);
    expect(releaseSection(result, '0.11.0')).toBe(releaseBody(groups));
    expect(releaseSection(result, '0.10.1')).toBe(releaseSection(notes, '0.10.1'));
    expect(releaseSection(result, '0.1.0')).toBeNull();
    expect(() => releaseNotesFor(notes, '0.11.0', '2026-02-31', groups)).toThrow(/date/);
  });
  it.each([
    ['x.major.md', 'Text'],
    ['foo.md', 'Text'],
    ['x.fixed.md', '  '],
    ['x.new.md', '- Bullet'],
    ['x.new.md', 'Text\n## Fake'],
    ['x.new.md', 'One\n\nTwo'],
    ['x.fixed.md', '[bad](javascript:bad)'],
  ])('rejects invalid %s content %s', (name, text) => {
    expect(() => fragmentGroups({ [name]: text })).toThrow(/docs\/changes|Release notes/);
  });
  it('selects minor only for features and patch for maintenance, improvements, security and fixes', () => {
    expect(planRelease(base)).toEqual({ action: 'release', version: '0.11.0', bump: 'minor' });
    for (const files of [{}, { 'x.improved.md': 'Better.' }, { 'x.fixed.md': 'Fixed.' }, { 'x.security.md': 'Safer.' }])
      expect(planRelease({ ...base, groups: fragmentGroups(files) })).toEqual({ action: 'release', version: '0.10.2', bump: 'patch' });
    expect(parseReleaseNotes(releaseNotesFor(notes, '0.10.2', '2026-12-05', []))[1]?.summary).toContain('maintenance');
    expect(planRelease({ ...base, appChanged: false, majorTarget: '1.0.0' }).action).toBe('nothing');
    expect(() => planRelease({ ...base, notes: notes.replace('## Next', '## Next\n\n### New\n\n- Oops') })).toThrow(/Leave/);
  });
  it('accepts only an explicit next major and ignores it once released', () => {
    expect(planRelease({ ...base, majorTarget: '1.0.0' })).toEqual({ action: 'release', version: '1.0.0', bump: 'major' });
    expect(releaseTarget('1.9.9', [], '2.0.0').version).toBe('2.0.0');
    expect(releaseTarget('1.0.0', [], '1.0.0').version).toBe('1.0.1');
    expect(releaseTarget('1.9.9', groups, '1.0.0').version).toBe('1.10.0');
    for (const version of ['2.0.0', '1.2.0', '1.0.0-beta.1', 'true', '1.0.0\nfoo=bar'])
      expect(() => releaseTarget('0.17.0', [], version)).toThrow(/RELEASE_MAJOR|major/);
  });
  it('preserves the version for reships and refuses inconsistent release history', () => {
    expect(planRelease({ ...base, published: '0.10.0', majorTarget: '1.0.0' })).toEqual({ action: 'reship', version: '0.10.1', bump: null });
    expect(() => planRelease({ ...base, packageVersion: '0.11.0' })).toThrow(/must match/);
    expect(() => planRelease({ ...base, published: '0.11.0' })).toThrow(/older than/);
    expect(() => planRelease({ ...base, published: '0.11.0-beta.1' })).toThrow(/Invalid published/);
  });
  it('changes only the version in package.json', () => {
    const text = '{\n  "name": "@gitedit/desktop",\n  "version": "0.10.1",\n  "private": true\n}\n';
    expect(packageJsonFor(text, '0.11.0')).toBe(text.replace('0.10.1', '0.11.0'));
  });
});

describe('app release inputs (#187)', () => {
  it('includes the app surfaces and shared inputs, excluding website, tests, docs and CI', () => {
    for (const path of [
      'apps/desktop/src/main.ts',
      'apps/web/vite.config.ts',
      'apps/relay/Dockerfile',
      'apps/web-sandbox/build.mjs',
      'packages/git/src/index.ts',
      'packages/drawio/webapp/gitedit/ai/style-reference.md',
      'patches/a.patch',
      'pnpm-workspace.yaml',
      'scripts/lib/installer.mjs',
    ])
      expect(isAppInput(path)).toBe(true);
    for (const path of [
      'docs/changes/x.new.md',
      'apps/website/src/page.ts',
      'apps/website/package.json',
      'apps/e2e/tests/web/foo.ts',
      'apps/desktop/test/fixtures/git.ts',
      'packages/ui/README.md',
      'packages/app/src/a.test.tsx',
      'packages/editor/e2e/mock.ts',
      '.github/workflows/release.yml',
    ])
      expect(isAppInput(path)).toBe(false);
  });
  it('distinguishes website lock updates from app importers, overrides and transitive-only updates', () => {
    const lock = 'lockfileVersion: 9\nimporters:\n\n  apps/website:\n    version: 1\n\n  apps/web:\n    version: 2\n\npackages:\n  a: 1';
    expect(appLockChanged(lock, lock.replace('version: 1', 'version: 2').replace('a: 1', 'a: 2'))).toBe(false);
    expect(appLockChanged(lock, lock.replace('version: 2', 'version: 3'))).toBe(true);
    expect(appLockChanged(lock, lock.replace('a: 1', 'a: 2'))).toBe(true);
    expect(appLockChanged(lock, 'overrides: {}\n' + lock)).toBe(true);
  });
});

describe('update info', () => {
  const yml = [
    'version: 0.11.0',
    'files:',
    '  - url: GitEdit.md-Setup.exe',
    '    sha512: OLD==',
    '    size: 100',
    'path: GitEdit.md-Setup.exe',
    'sha512: OLD==',
    "releaseDate: '2026-12-05T10:00:00.000Z'",
    '',
  ].join('\n');

  it('reads the version of an update feed', () => {
    expect(updateInfoVersion(yml)).toBe('0.11.0');
    expect(updateInfoVersion("version: '0.12.0-beta.2'\n")).toBe('0.12.0-beta.2');
    expect(updateInfoVersion('files: []\n')).toBeNull();
  });

  it('describes a changed installer (a signed one) and leaves the rest byte for byte', () => {
    const after = updateInfoWithFile(yml, 'GitEdit.md-Setup.exe', { sha512: 'NEW==', size: 200 });
    expect(after).toBe(yml.replaceAll('OLD==', 'NEW==').replace('size: 100', 'size: 200'));
    expect(updateInfoWithFile(after, 'GitEdit.md-Setup.exe', { sha512: 'NEW==', size: 200 })).toBe(after);
    expect(() => updateInfoWithFile(yml, 'Other.exe', { sha512: 'X', size: 1 })).toThrow(/does not list/);
  });
});
