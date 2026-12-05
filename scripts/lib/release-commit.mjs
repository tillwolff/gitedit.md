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
