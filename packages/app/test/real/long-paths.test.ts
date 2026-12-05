// @vitest-environment node
/// <reference types="node" />
/**
 * Pages beyond Windows' MAX_PATH (260 characters) in a repository without `core.longpaths`, Git for Windows' default
 * (NFR-10): GitEdit writes them through Node, which handles long paths, so git must see them too. A page created in a
 * deep section and an edit of a committed deep page are in the page tree and in Changes, and Commit all commits them.
 *
 * `core.longpaths=false` reaches git through the environment (`GIT_CONFIG_COUNT`), so no git config file is written; it
 * overrides the fixture's own `core.longpaths=true`.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';

const T = 120_000;
const SEG = 'a-long-section-name-for-the-windows-max-path-check-x';
const SECTION = `docs/${SEG}1/${SEG}2/${SEG}3/${SEG}4`;
const TRACKED = `${SECTION}/tracked-deep-page.md`;
const KEYS = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'];

describe.runIf(process.platform === 'win32')('pages beyond MAX_PATH without core.longpaths', () => {
  let h: GitHarness;
  const saved = new Map<string, string | undefined>();
  beforeAll(async () => {
    h = await createGitHarness('clean');
    // A committed deep section; its README is under 260 characters, the pages created in it are not.
    mkdirSync(join(h.repo, SECTION), { recursive: true });
    writeFileSync(join(h.repo, SECTION, 'README.md'), '# Enterprise\n');
    writeFileSync(join(h.repo, TRACKED), '# Tracked deep page\n');
    git(h.repo, ['add', '-A']);
    git(h.repo, ['commit', '-q', '--no-verify', '-m', 'docs: enterprise section']);
    for (const k of KEYS) saved.set(k, process.env[k]);
    Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.longpaths', GIT_CONFIG_VALUE_0: 'false' });
    await h.services.git.refresh();
  }, 300_000);
  afterAll(async () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await h?.dispose();
  }, 60_000);

  it(
    'lists a new deep page and an edited one in the tree and in Changes, and Commit all commits both',
    async () => {
      const applied = await h.services.workspace.apply(
        (await h.services.workspace.plan({ kind: 'createPage', folder: SECTION, title: 'How to configure single sign-on for enterprise tenants' })).id,
      );
      const page = applied.resultPath!;
      expect(join(h.repo, page).length).toBeGreaterThan(260);
      expect(existsSync(join(h.repo, page))).toBe(true);
      const deep = await h.services.pages.openEditor(TRACKED);
      const text = deep.initial.text;
      deep.update({ edits: [{ from: text.length, to: text.length, insert: 'Edited.\n' }], text: `${text}Edited.\n` });
      await deep.flush();
      await deep.close();

      await h.services.git.refresh();
      const listed = await until(() => {
        const paths = Object.values(h.services.git.changes.get()?.groups ?? {})
          .flat()
          .map((e) => e.path);
        if (!paths.includes(page) || !paths.includes(TRACKED)) throw new Error(`Changes lists ${JSON.stringify(paths)}`);
        return paths;
      });
      expect(listed).toEqual(expect.arrayContaining([page, TRACKED]));
      await until(() => {
        if (![...h.services.workspace.tree.get()!.nodes.values()].some((n) => n.path === page)) throw new Error('not in the page tree');
      });

      await h.services.git.commit({ message: 'docs: single sign-on', signoff: false, all: true }).result;
      const committed = git(h.repo, ['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean);
      expect(committed).toEqual(expect.arrayContaining([page, TRACKED]));
      expect(git(h.repo, ['-c', 'core.longpaths=true', 'status', '--porcelain', '-uall'])).toBe('');
    },
    T,
  );
});
