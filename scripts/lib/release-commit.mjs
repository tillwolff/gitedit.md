// Production and beta use the same release target (#187). No installed dependencies in the release commit job (D-50).
import { compareVersions, parseReleaseNotes } from '../../packages/markdown/src/release-notes.ts';

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;

/** A target set by the owner expires after that major. No change file or commit can request one. */
export function releaseTarget(version, groups, majorTarget = '') {
  const match = RELEASE.exec(version);
  if (!match) throw new Error(`${version} is not a production version (x.y.z).`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (majorTarget) {
    if (!/^[1-9]\d*\.0\.0$/.test(majorTarget)) throw new Error('RELEASE_MAJOR must be a version such as 1.0.0.');
    if (compareVersions(majorTarget, version) > 0) {
      if (majorTarget !== `${major + 1}.0.0`) throw new Error(`The next major after ${version} is ${major + 1}.0.0.`);
      return { version: majorTarget, bump: 'major' };
    }
  }
  return groups.some((group) => group.title === 'New')
    ? { version: `${major}.${minor + 1}.0`, bump: 'minor' }
    : { version: `${major}.${minor}.${patch + 1}`, bump: 'patch' };
}

/** A maintenance patch gets an honest summary even when there is no user-visible change. */
export function releaseBody(groups) {
  if (!groups.length) return 'This update includes maintenance changes.';
  return groups.map(({ title, items }) => `### ${title}\n\n${items.map((item) => '- ' + item).join('\n')}`).join('\n\n');
}

/** A failed production release keeps its number and notes. Website and docs-only promotions need no app release. */
export function planRelease({ notes, packageVersion, published, groups, appChanged, majorTarget }) {
  const releases = parseReleaseNotes(notes);
  if (releases[0]?.version !== null || releases[0].groups.length || releases[0].summary)
    throw new Error('Leave "## Next" empty in docs/RELEASE_NOTES.md. Add one file per change to docs/changes/.');
  if (!RELEASE.test(packageVersion)) throw new Error(`apps/desktop/package.json has ${packageVersion}, not a production version (x.y.z).`);
  if (published && !RELEASE.test(published)) throw new Error('Invalid published production version.');
  if (published && compareVersions(packageVersion, published) < 0)
    throw new Error(`apps/desktop/package.json has ${packageVersion}, older than the published ${published}.`);
  if (releases[1]?.version !== packageVersion) throw new Error(`The latest section in docs/RELEASE_NOTES.md must match ${packageVersion}.`);
  if (published && compareVersions(packageVersion, published) > 0) {
    return { action: 'reship', version: packageVersion, bump: null };
  }
  if (!appChanged) return { action: 'nothing', version: null, bump: null };
  return { action: 'release', ...releaseTarget(packageVersion, groups, majorTarget) };
}

/** Insert the compiled section under the empty Next heading and validate it with the website's parser. */
export function releaseNotesFor(notes, version, date, groups) {
  const result = notes.replace(/^## Next[ \t]*$/m, () => `## Next\n\n## ${version} (${date})\n\n${releaseBody(groups)}`);
  if (parseReleaseNotes(result)[1]?.version !== version) throw new Error(`Could not insert ${version} under "## Next".`);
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
