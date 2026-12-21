// Release planning, previews and the production release commit (D-47, #187). Bare Node, no credentials.
//   pnpm release:commit plan [--beta] [--base <ref>] [--published <version>|none]
//   pnpm release:commit apply [--date YYYY-MM-DD] [--base <ref>] [--published <version>|none]
//   pnpm release:commit notes <version> [--links]
// Promotions compare the merge with its first parent. Local plans compare with the current production tag.
import { appendFile, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { WEBSITE_URL } from '../apps/desktop/src/shared/constants.ts';
import { appChangedSince, appPrsWithoutNotes, changesDir, readChanges } from './lib/changes.mjs';
import { packageJsonFor, planRelease, releaseBody, releaseNotesFor, releaseSection, updateInfoVersion } from './lib/release-commit.mjs';
import { compareVersions, isChannelVersion, nextBetaVersion } from './lib/release.mjs';
import { checkNode, fail, git, root, runMain } from './lib/run.mjs';

const NOTES = join(root, 'docs/RELEASE_NOTES.md');
const PACKAGE = join(root, 'apps/desktop/package.json');

/** The newest published production version: `version:` of the public update feed, `null` before the first release. */
async function publishedVersion(given) {
  if (given) return given === 'none' ? null : given;
  const url = `${WEBSITE_URL}/updates/latest.yml`;
  const response = await fetch(url);
  if (response.status === 404) return null;
  if (!response.ok) fail(`${url} answered ${response.status}; pass --published <version> to name the newest published version.`);
  return updateInfoVersion(await response.text()) ?? fail(`${url} names no version.`);
}

async function output(values) {
  if (!process.env.GITHUB_OUTPUT) return;
  await appendFile(
    process.env.GITHUB_OUTPUT,
    Object.entries(values)
      .map(([key, value]) => `${key}=${value ?? ''}\n`)
      .join(''),
  );
}

async function plan(values, apply) {
  const [notes, packageText, { names, groups }] = await Promise.all([readFile(NOTES, 'utf8'), readFile(PACKAGE, 'utf8'), readChanges()]);
  const packageVersion = JSON.parse(packageText).version;
  const published = values.beta ? packageVersion : await publishedVersion(values.published);
  const tags = (await git(['tag', '--list', 'v*'])).split('\n').map((tag) => tag.slice(1));
  if (!values.beta && !values.published) {
    const newest = tags
      .filter((tag) => isChannelVersion('production', tag))
      .sort(compareVersions)
      .at(-1);
    if (newest && newest !== published)
      fail(`Production tag ${newest} and update feed ${published ?? 'none'} disagree. Check the last publish before continuing.`);
  }
  const retry = published && compareVersions(packageVersion, published) > 0;
  const base = values.base ?? `v${packageVersion}`;
  const appChanged = !retry && (await appChangedSince(base));
  const { action, version, bump } = planRelease({ notes, packageVersion, published, groups, appChanged, majorTarget: process.env.RELEASE_MAJOR });
  if (action === 'reship' && (names.length || (await git(['log', '-1', '--format=%s'])) !== `chore(desktop): release ${version}`))
    fail(`Finish publishing the existing release commit for ${version} before merging another release.`);

  const preview = values.beta && version ? nextBetaVersion(version, tags) : version;
  const title =
    action === 'nothing'
      ? 'No app changes to release'
      : action === 'reship'
        ? `Ship ${version} again`
        : `${values.beta ? 'Beta preview' : 'Release'} ${preview} (${bump})`;
  const body = action === 'release' ? releaseBody(groups) : action === 'reship' ? releaseSection(notes, version) : '';
  const review = action === 'release' ? await appPrsWithoutNotes(base) : [];
  const reminder = review.length ? `\nCheck that these app PRs without notes are internal changes only — ${review.join(', ')}.\n` : '';
  const summary = `## ${title}\n\n${body}\n${reminder}`;
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);

  if (apply && action === 'release') {
    const date = values.date ?? new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail('--date takes YYYY-MM-DD.');
    const nextNotes = releaseNotesFor(notes, version, date, groups);
    const nextPackage = packageJsonFor(packageText, version);
    await writeFile(NOTES, nextNotes);
    await writeFile(PACKAGE, nextPackage);
    for (const name of names) await unlink(join(changesDir, name));
  }
  await output({ action, version });
}

runMain('release:commit', async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { published: { type: 'string' }, date: { type: 'string' }, links: { type: 'boolean' }, beta: { type: 'boolean' }, base: { type: 'string' } },
  });
  const [command, ...args] = positionals;
  await checkNode();
  if (command === 'plan' || command === 'apply') {
    if (values.beta && command === 'apply') fail('A beta has no version commit.');
    return plan(values, command === 'apply');
  }
  if (command === 'notes') {
    const [version] = args;
    const section = releaseSection(await readFile(NOTES, 'utf8'), version ?? fail('Name the version: pnpm release:commit notes <version>'));
    console.log(section ?? fail(`docs/RELEASE_NOTES.md has no section for ${version}.`));
    if (values.links) console.log(`\n[Download GitEdit.md ${version}](${WEBSITE_URL}/release-notes#v${version}) for Windows from the website.`);
    return;
  }
  fail('Usage: pnpm release:commit plan [--beta] | apply [--date YYYY-MM-DD] | notes <version> [--links]');
});
