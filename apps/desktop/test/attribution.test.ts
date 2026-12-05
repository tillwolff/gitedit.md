import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

/** The notices of the marks the app borrows (the GitHub Copilot icon), next to the brand assets. */
const notices = () => readFile(new URL('../build/ATTRIBUTION.txt', import.meta.url), 'utf8');

describe('build/ATTRIBUTION.txt: the borrowed marks (D-42)', () => {
  it('keeps the GitHub Copilot icon’s MIT copyright and permission notice', async () => {
    const text = await notices();
    expect(text).toContain('`brand-copilot`');
    expect(text).toContain('Primer Octicons');
    expect(text).toMatch(/Copyright \(c\) \d{4} GitHub Inc\./);
    expect(text).toContain('The above copyright notice and this permission notice shall be included in all');
  });

  it('names where the GitHub Copilot icon was taken from: simple-icons’ version of Octicons’ copilot-24', async () => {
    // The glyph is byte for byte simple-icons' `githubcopilot`, whose path differs from every Octicons release, so the
    // notice must not claim it is Octicons' file unmodified.
    const text = await notices();
    expect(text).toContain('in the version simple-icons publishes (`githubcopilot`');
    expect(text).toContain('Original: https://github.com/simple-icons/simple-icons');
    expect(text).not.toMatch(/Primer Octicons, copied unmodified/);
  });

  it('keeps Lucide’s ISC notice (and Feather’s MIT notice) for the UI icons taken from it', async () => {
    const text = await notices();
    expect(text).toContain('Lucide icons (UI icons in packages/ui/src/icons.tsx)');
    expect(text).toContain('ISC License');
    expect(text).toMatch(/Copyright \(c\) \d{4} Lucide Icons and Contributors/);
    expect(text).toContain('Copyright (c) 2013-present Cole Bemis');
    for (const name of ['git-merge', 'git-graph', 'git-compare', 'log-out', 'chevrons-up-down']) expect(text).toContain(name);
  });

  it('no longer credits the Git logo: the GitEdit.md mark is our own since logo proposal 18 (D-44)', async () => {
    expect(await notices()).not.toContain('Jason Long');
  });
});

describe('Help > About: the copyright line (AGPL-3.0 section 5(d), D-46)', () => {
  it('is the copyright electron-builder writes into the app', async () => {
    const builder = await readFile(new URL('../electron-builder.yml', import.meta.url), 'utf8');
    const about = await readFile(new URL('../../../packages/app/src/dialogs/repo/AboutDialog.tsx', import.meta.url), 'utf8');
    const copyright = /^copyright: (.+)$/m.exec(builder)?.[1];
    expect(copyright).toMatch(/^Copyright © \d{4} /);
    expect(about).toContain(`export const COPYRIGHT = '${copyright}.';`);
  });
});
