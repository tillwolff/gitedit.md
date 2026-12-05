// `pnpm release:commit` (D-47): the release commit of a production release, which the Release workflow
// (.github/workflows/release.yml) makes on `stable` after a pull request from `beta` is merged, and the checks around
// it. Needs no `pnpm install` and no credentials: the newest published version comes from the website's public update
// feed (`/updates/latest.yml`). docs/RELEASING.md describes the process.
//
//   pnpm release:commit plan                     what the next production release does: release, reship or nothing
//   pnpm release:commit apply [--date <day>]     writes the release commit's changes into the working tree (no commit);
//                                                fails when there is nothing to release
//   pnpm release:commit notes <version> [--links]
//                                                the version's section of the release notes; with --links followed by
//                                                a link to its downloads (the GitHub Release text)
//   pnpm release:commit merge-notes <version> <ref>
//                                                while <ref> (the released branch) is merged into this one: writes the
//                                                release notes with this branch's newer "## Next" entries kept out of
//                                                the released section (HEAD's file + <ref>'s)
//   pnpm release:commit check-merge <version> <ref>
//                                                fails unless the version's section reads the same here and in <ref>
//
//   --published <version>   the newest published production version, instead of reading the update feed ('none': none)
//
// In GitHub Actions `plan` and `apply` also write `action=` and `version=` to $GITHUB_OUTPUT.

import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { WEBSITE_URL } from '../apps/desktop/src/shared/constants.ts';
import { mergeReleaseNotes, packageJsonFor, planRelease, releaseNotesFor, releaseSection, updateInfoVersion } from './lib/release-commit.mjs';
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

async function plan(values) {
  const published = await publishedVersion(values.published);
  const [notes, packageText] = await Promise.all([readFile(NOTES, 'utf8'), readFile(PACKAGE, 'utf8')]);
  const result = planRelease({ notes, packageVersion: JSON.parse(packageText).version, published });
  console.log(`[release:commit] newest published: ${published ?? 'none'}; apps/desktop/package.json: ${JSON.parse(packageText).version}`);
  return { ...result, notes, packageText };
}

runMain('release:commit', async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { published: { type: 'string' }, date: { type: 'string' }, links: { type: 'boolean', default: false } },
  });
  const [command, ...args] = positionals;
  await checkNode();
  if (command === 'plan') {
    const { action, version, bump } = await plan(values);
    const what = { release: `release ${version} (${bump})`, reship: `ship ${version} again (its release commit exists)`, nothing: 'nothing to release' };
    console.log(`[release:commit] ${what[action]}`);
    await output({ action, version });
    return;
  }
  if (command === 'apply') {
    const { action, version, notes, packageText } = await plan(values);
    if (action === 'nothing') fail('"## Next" in docs/RELEASE_NOTES.md is empty: there is nothing to release.');
    if (action === 'release') {
      const date = values.date ?? new Date().toISOString().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(`--date takes YYYY-MM-DD, not ${date}.`);
      await writeFile(NOTES, releaseNotesFor(notes, version, date));
      await writeFile(PACKAGE, packageJsonFor(packageText, version));
      console.log(
        `[release:commit] ${version} (${date}): apps/desktop/package.json and docs/RELEASE_NOTES.md changed; commit them as "chore(desktop): release ${version}".`,
      );
    } else console.log(`[release:commit] ${version} has its release commit already; nothing changed.`);
    await output({ action, version });
    return;
  }
  if (command === 'notes') {
    const [version] = args;
    const section = releaseSection(await readFile(NOTES, 'utf8'), version ?? fail('Name the version: pnpm release:commit notes <version>'));
    console.log(section ?? fail(`docs/RELEASE_NOTES.md has no section for ${version}.`));
    if (values.links) console.log(`\n[Download GitEdit.md ${version}](${WEBSITE_URL}/release-notes#v${version}) for Windows from the website.`);
    return;
  }
  if (command === 'merge-notes') {
    const [version, ref] = args;
    if (!version || !ref) fail('Usage: pnpm release:commit merge-notes <version> <ref>');
    const [ours, theirs] = await Promise.all([git(['show', 'HEAD:docs/RELEASE_NOTES.md']), git(['show', `${ref}:docs/RELEASE_NOTES.md`])]);
    // `git show` output comes trimmed: end the file with its newline again.
    const { notes, kept } = mergeReleaseNotes({ ours, theirs, version });
    await writeFile(NOTES, `${notes.trimEnd()}\n`);
    console.log(`[release:commit] docs/RELEASE_NOTES.md merged: the section of ${version} from ${ref}; ${kept.length} newer entries stay under "## Next".`);
    // An entry reworded after the release was cut shows up here as well; it then needs removing by hand.
    for (const entry of kept) console.log(`[release:commit]   kept: ${entry.replaceAll('\n', ' ')}`);
    return;
  }
  if (command === 'check-merge') {
    const [version, ref] = args;
    if (!version || !ref) fail('Usage: pnpm release:commit check-merge <version> <ref>');
    const here = releaseSection(await readFile(NOTES, 'utf8'), version);
    const there = releaseSection(await git(['show', `${ref}:docs/RELEASE_NOTES.md`]), version);
    if (there === null) fail(`${ref} has no section for ${version} in docs/RELEASE_NOTES.md.`);
    if (here !== there)
      fail(`The section of ${version} in docs/RELEASE_NOTES.md differs from ${ref}: an entry added to "## Next" meanwhile landed in it. Merge ${ref} by hand.`);
    console.log(`[release:commit] the section of ${version} reads the same as in ${ref}.`);
    return;
  }
  fail(
    'Usage: pnpm release:commit plan | apply [--date YYYY-MM-DD] | notes <version> [--links] | merge-notes <version> <ref> | check-merge <version> <ref> [--published <version>]',
  );
});
