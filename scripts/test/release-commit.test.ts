import { describe, expect, it } from 'vitest';
import {
  bumpOf,
  bumpVersion,
  mergeReleaseNotes,
  packageJsonFor,
  planRelease,
  releaseNotesFor,
  releaseSection,
  updateInfoVersion,
} from '../lib/release-commit.mjs';
import { updateInfoWithFile } from '../lib/update-info.mjs';
import { parseReleaseNotes } from '../../apps/website/src/release-notes.ts';

/**
 * The release commit the Release workflow makes on stable (D-29, D-47): the version "## Next" asks for, the notes and
 * package.json it changes, and merging stable back into beta and develop with the released section intact.
 */

const notes = (next: string) =>
  ['# Release notes', '', 'Maintainer notes.', '', '## Next', '', next, '', '## 0.10.1 (2026-10-20)', '', '### Fixed', '', '- Fixed a thing.', ''].join('\n');

describe('bumpOf and bumpVersion', () => {
  it('asks for a minor release for New or Improved, a patch for Fixed or Security only, nothing when empty', () => {
    expect(bumpOf(parseReleaseNotes(notes('### New\n\n- A thing.')))).toBe('minor');
    expect(bumpOf(parseReleaseNotes(notes('### Fixed\n\n- A fix.\n\n### Improved\n\n- Better.')))).toBe('minor');
    expect(bumpOf(parseReleaseNotes(notes('### Fixed\n\n- A fix.\n\n### Security\n\n- Safer.')))).toBe('patch');
    expect(bumpOf(parseReleaseNotes(notes('')))).toBeNull();
  });

  it('counts up from the current version', () => {
    expect(bumpVersion('0.10.1', 'minor')).toBe('0.11.0');
    expect(bumpVersion('0.10.1', 'patch')).toBe('0.10.2');
    expect(bumpVersion('1.9.3', 'minor')).toBe('1.10.0');
    expect(() => bumpVersion('0.11.0-beta.1', 'minor')).toThrow(/production version/);
  });
});

describe('planRelease', () => {
  it('releases the next version when package.json is the published one', () => {
    expect(planRelease({ notes: notes('### New\n\n- A thing.'), packageVersion: '0.10.1', published: '0.10.1' })).toEqual({
      action: 'release',
      version: '0.11.0',
      bump: 'minor',
    });
    expect(planRelease({ notes: notes('### Fixed\n\n- A fix.'), packageVersion: '0.10.1', published: null }).version).toBe('0.10.2');
  });

  it('has nothing to do when "## Next" is empty', () => {
    expect(planRelease({ notes: notes(''), packageVersion: '0.10.1', published: '0.10.1' }).action).toBe('nothing');
  });

  it('ships an unpublished version in package.json again instead of skipping it', () => {
    const released = releaseNotesFor(notes('### New\n\n- A thing.'), '0.11.0', '2026-12-05');
    expect(planRelease({ notes: released, packageVersion: '0.11.0', published: '0.10.1' })).toEqual({ action: 'reship', version: '0.11.0', bump: null });
    expect(() => planRelease({ notes: notes(''), packageVersion: '0.11.0', published: '0.10.1' })).toThrow(/no section for it/);
    expect(() => planRelease({ notes: notes(''), packageVersion: '0.10.0', published: '0.10.1' })).toThrow(/older than the published/);
  });
});

describe('releaseNotesFor and packageJsonFor', () => {
  it('renames "## Next" to the dated version and starts a new, empty one above it', () => {
    const before = notes('### New\n\n- A thing.');
    const after = releaseNotesFor(before, '0.11.0', '2026-12-05');
    expect(after).toBe(before.replace('## Next\n', '## Next\n\n## 0.11.0 (2026-12-05)\n'));
    const releases = parseReleaseNotes(after);
    expect(releases.map((release) => release.version)).toEqual([null, '0.11.0', '0.10.1']);
    expect(releases[0]?.groups).toEqual([]);
  });

  it('refuses notes without "## Next"', () => {
    expect(() => releaseNotesFor('# Release notes\n\n## 0.10.1 (2026-10-20)\n', '0.11.0', '2026-12-05')).toThrow(/no "## Next"/);
  });

  it('changes only the version in package.json', () => {
    const text = '{\n  "name": "@gitedit/desktop",\n  "version": "0.10.1",\n  "private": true\n}\n';
    expect(packageJsonFor(text, '0.11.0')).toBe(text.replace('0.10.1', '0.11.0'));
  });
});

describe('releaseSection', () => {
  it('returns the lines of a version without its heading, and null for a missing one', () => {
    const released = releaseNotesFor(notes('### New\n\n- A thing.'), '0.11.0', '2026-12-05');
    expect(releaseSection(released, '0.11.0')).toBe('### New\n\n- A thing.');
    expect(releaseSection(released, '0.10.1')).toBe('### Fixed\n\n- Fixed a thing.');
    expect(releaseSection(released, '0.9.0')).toBeNull();
  });

  it('tells a section that gained an entry in a merge from the released one', () => {
    const released = releaseNotesFor(notes('### New\n\n- A thing.'), '0.11.0', '2026-12-05');
    // What a clean merge produces when develop added an entry under "## Next" meanwhile: it lands under 0.11.0.
    const merged = released.replace('- A thing.', '- A thing.\n- Added on develop meanwhile.');
    expect(releaseSection(merged, '0.11.0')).not.toBe(releaseSection(released, '0.11.0'));
  });
});

describe('mergeReleaseNotes', () => {
  const released = releaseNotesFor(notes('### New\n\n- A thing.\n\n### Fixed\n\n- A fix,\n  on two lines.'), '0.11.0', '2026-12-06');

  it('keeps entries added to "## Next" after the release was cut out of the released section', () => {
    // develop got two more entries after its "## Next" went to beta and then into the release.
    const ours = notes('### New\n\n- A thing.\n- A newer thing.\n\n### Fixed\n\n- A fix,\n  on two lines.\n\n### Security\n\n- Safer.');
    const { notes: merged, kept } = mergeReleaseNotes({ ours, theirs: released, version: '0.11.0' });
    expect(releaseSection(merged, '0.11.0')).toBe(releaseSection(released, '0.11.0'));
    const next = parseReleaseNotes(merged).find((release) => release.version === null);
    expect(next?.groups.map((group) => [group.title, group.items.length])).toEqual([
      ['New', 1],
      ['Security', 1],
    ]);
    expect(merged).toContain('## Next\n\n### New\n\n- A newer thing.\n\n### Security\n\n- Safer.\n\n## 0.11.0 (2026-12-06)');
    expect(merged).toContain('## 0.10.1 (2026-10-20)');
    expect(kept).toEqual(['- A newer thing.', '- Safer.']);
  });

  it('leaves an empty "## Next" when nothing was added, and keeps the text above it', () => {
    const ours = notes('### New\n\n- A thing.\n\n### Fixed\n\n- A fix,\n  on two lines.').replace('Maintainer notes.', 'Newer maintainer notes.');
    const { notes: merged } = mergeReleaseNotes({ ours, theirs: released, version: '0.11.0' });
    expect(merged).toContain('Newer maintainer notes.\n\n## Next\n\n## 0.11.0 (2026-12-06)');
  });

  it('keeps a summary paragraph of several lines in one piece', () => {
    const ours = notes('A summary\nover two lines.\n\n### New\n\n- A thing.\n\n### Fixed\n\n- A fix,\n  on two lines.');
    const { notes: merged } = mergeReleaseNotes({ ours, theirs: released, version: '0.11.0' });
    expect(merged).toContain('## Next\n\nA summary\nover two lines.\n\n## 0.11.0');
  });

  it('keeps every released section when stable has moved on to a newer version', () => {
    const newer = releaseNotesFor(released.replace('## Next\n\n', '## Next\n\n### Fixed\n\n- Another fix.\n\n'), '0.11.1', '2026-12-07');
    const { notes: merged } = mergeReleaseNotes({ ours: notes('### New\n\n- A thing.'), theirs: newer, version: '0.11.0' });
    expect(merged).toContain('## 0.11.1 (2026-12-07)');
    expect(releaseSection(merged, '0.11.0')).toBe(releaseSection(released, '0.11.0'));
  });

  it('fails without the released section', () => {
    expect(() => mergeReleaseNotes({ ours: notes(''), theirs: notes(''), version: '0.11.0' })).toThrow(/no section for 0.11.0/);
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
