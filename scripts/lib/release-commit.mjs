// The release commit of a production release (D-29, D-41, D-47): the version that `## Next` in docs/RELEASE_NOTES.md
// asks for, and the edits that release it (the version in apps/desktop/package.json, `## Next` renamed to the
// version's section). Pure functions over file contents, used by scripts/release-commit.mjs (GitHub Actions and
// local) and tested in scripts/test/release-commit.test.ts. Imports nothing that needs `pnpm install`, so the release
// workflow's git-only jobs can run it with a bare Node.

import { compareVersions, parseReleaseNotes } from '../../apps/website/src/release-notes.ts';

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;

/** The release `## Next` asks for: `minor` when it has New or Improved entries, `patch` for Fixed or Security only, `null` when empty. */
export function bumpOf(releases) {
  const next = releases.find((release) => release.version === null);
  const groups = (next?.groups ?? []).filter((group) => group.items.length > 0).map((group) => group.title);
  if (groups.includes('New') || groups.includes('Improved')) return 'minor';
  if (groups.length > 0) return 'patch';
  return null;
}

/** `0.10.1` + `minor` = `0.11.0`; + `patch` = `0.10.2`. */
export function bumpVersion(version, bump) {
  const match = RELEASE.exec(version);
  if (!match) throw new Error(`${version} is not a production version (x.y.z).`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  if (bump === 'patch') return `${major}.${minor}.${patch + 1}`;
  throw new Error(`Unknown version bump "${bump}".`);
}

/**
 * What the next production release does, from the release notes, the version in apps/desktop/package.json and the
 * newest published production version (`null` before the first):
 * - `release`: a new version from `## Next`, which the release commit sets;
 * - `reship`: package.json is ahead of the newest published version, so a release failed after its release commit;
 *   that version ships again, without a new commit (its section must exist);
 * - `nothing`: `## Next` is empty and nothing is pending.
 */
export function planRelease({ notes, packageVersion, published }) {
  const releases = parseReleaseNotes(notes);
  if (!RELEASE.test(packageVersion)) throw new Error(`apps/desktop/package.json has ${packageVersion}, not a production version (x.y.z).`);
  if (published && compareVersions(packageVersion, published) < 0)
    throw new Error(`apps/desktop/package.json has ${packageVersion}, older than the published ${published}.`);
  if (published && compareVersions(packageVersion, published) > 0) {
    if (!releases.some((release) => release.version === packageVersion))
      throw new Error(`apps/desktop/package.json has ${packageVersion}, which is not published, but docs/RELEASE_NOTES.md has no section for it.`);
    return { action: 'reship', version: packageVersion, bump: null };
  }
  const bump = bumpOf(releases);
  if (!bump) return { action: 'nothing', version: null, bump: null };
  return { action: 'release', version: bumpVersion(packageVersion, bump), bump };
}

/** The release notes with `## Next` renamed to `## <version> (<date>)` and a new, empty `## Next` above it. */
export function releaseNotesFor(notes, version, date) {
  const lines = notes.split('\n');
  const index = lines.findIndex((line) => line.trimEnd() === '## Next');
  if (index === -1) throw new Error('docs/RELEASE_NOTES.md has no "## Next" section.');
  lines.splice(index, 1, '## Next', '', `## ${version} (${date})`);
  const result = lines.join('\n');
  // Fails here, not in the website build, if the result is not valid.
  if (!parseReleaseNotes(result).some((release) => release.version === version)) throw new Error(`The release notes do not list ${version} after the change.`);
  return result;
}

/** apps/desktop/package.json with `version` set, the rest byte for byte. */
export function packageJsonFor(text, version) {
  const pattern = /^(\s*"version":\s*")[^"]*(")/m;
  if (!pattern.test(text)) throw new Error('apps/desktop/package.json has no "version".');
  return text.replace(pattern, `$1${version}$2`);
}

/** The lines of `## <version> (...)` in the release notes, without the heading, trimmed; `null` when there is no such section. */
export function releaseSection(notes, version) {
  const lines = notes.replaceAll('\r\n', '\n').split('\n');
  const start = lines.findIndex((line) => line.startsWith(`## ${version} (`));
  if (start === -1) return null;
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .join('\n')
    .trim();
}

/** The `version:` of electron-updater's update info (`latest.yml`), or `null`. */
export function updateInfoVersion(yml) {
  return /^version:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(yml)?.[1] ?? null;
}

/** `## Next`'s lines, split into a heading line, `- ` items (with their indented continuation lines) and other text. */
function blocksOf(lines) {
  const blocks = [];
  for (const line of lines) {
    const last = blocks.at(-1);
    if (line.startsWith('- ')) blocks.push({ kind: 'item', lines: [line] });
    else if (line.startsWith('### ')) blocks.push({ kind: 'group', lines: [line] });
    else if (line.trim() === '') blocks.push({ kind: 'blank', lines: [line] });
    else if ((last?.kind === 'item' && line.startsWith('  ')) || last?.kind === 'text') last.lines.push(line);
    else blocks.push({ kind: 'text', lines: [line] });
  }
  return blocks;
}

const key = (lines) => lines.map((line) => line.trim()).join(' ');

/**
 * docs/RELEASE_NOTES.md of a branch that the released branch is merged back into (D-47): `ours` is the branch's own
 * file before the merge, `theirs` the released branch's, with `## <version> (...)`. Git merges the two cleanly but
 * wrongly when the branch added entries to `## Next` after the release was cut: the new entries end up in the released
 * section. This keeps the branch's `## Next` minus everything the release shipped (empty groups dropped), followed by
 * the released section and the older versions from `theirs`, and the branch's own text above `## Next`. Entries are
 * matched by their text: one reworded after the release was cut stays under `## Next` (and in `kept`, which the
 * workflow prints so that it can be removed by hand). Returns the notes and the entries kept under `## Next`.
 */
export function mergeReleaseNotes({ ours, theirs, version }) {
  const our = ours.replaceAll('\r\n', '\n').split('\n');
  const their = theirs.replaceAll('\r\n', '\n').split('\n');
  const nextStart = our.findIndex((line) => line.trimEnd() === '## Next');
  if (nextStart === -1) throw new Error('docs/RELEASE_NOTES.md has no "## Next" section.');
  const nextEnd = our.findIndex((line, index) => index > nextStart && line.startsWith('## '));
  const released = their.findIndex((line) => line.startsWith(`## ${version} (`));
  if (released === -1) throw new Error(`The released docs/RELEASE_NOTES.md has no section for ${version}.`);
  const releasedEnd = their.findIndex((line, index) => index > released && line.startsWith('## '));
  const shipped = new Set(
    blocksOf(their.slice(released + 1, releasedEnd === -1 ? undefined : releasedEnd))
      .filter((block) => block.kind === 'item' || block.kind === 'text')
      .map((block) => key(block.lines)),
  );

  // What `## Next` still has to release, by group (blank lines between entries kept, empty groups dropped); text (a
  // summary paragraph) only if the release did not ship it.
  const segments = [{ heading: null, blocks: [] }];
  for (const block of blocksOf(our.slice(nextStart + 1, nextEnd === -1 ? undefined : nextEnd))) {
    if (block.kind === 'group') segments.push({ heading: block.lines[0], blocks: [] });
    else if (block.kind === 'blank' || !shipped.has(key(block.lines))) segments.at(-1).blocks.push(block);
  }
  const remaining = segments
    .map((segment) => ({ ...segment, items: segment.blocks.filter((block) => block.kind !== 'blank').map((block) => block.lines) }))
    .filter((segment) => segment.items.length > 0);
  const next = remaining.flatMap((segment) => {
    const lines = segment.blocks
      .flatMap((block) => block.lines)
      .filter((line, index, all) => line.trim() !== '' || (index > 0 && all[index - 1].trim() !== ''));
    while (lines.length > 0 && lines[0].trim() === '') lines.shift();
    while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop();
    return [...(segment.heading ? [segment.heading, ''] : []), ...lines, ''];
  });

  // Every released section from `theirs`, starting at its newest, even if `version` is not the newest any more.
  const sections = their.findIndex((line) => line.startsWith('## ') && line.trimEnd() !== '## Next');
  const result = [...our.slice(0, nextStart), '## Next', '', ...next, ...their.slice(sections)].join('\n');
  const releases = parseReleaseNotes(result);
  if (releaseSection(result, version) !== releaseSection(theirs, version) || !releases.some((release) => release.version === null))
    throw new Error(`Merging the release notes of ${version} went wrong; merge them by hand.`);
  return { notes: result, kept: remaining.flatMap((segment) => segment.items.map((lines) => lines.join('\n'))) };
}
