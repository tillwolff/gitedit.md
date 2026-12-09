// @vitest-environment node
/// <reference types="node" />
/**
 * The real merge service against the design fixture through the desktop host core and real git (MergeStart and
 * Merge boards; FR-GIT-06, FR-GIT-07, FR-GIT-14, FR-GIT-04):
 * - the full round trip of the Merge board (`--state merge-ready`: main into docs/deploy-guide, 2 conflicts in
 *   Deploy to production and 1 in Glossary), ending with the set-aside work put back and a clean `git fsck`;
 * - re-entry after the window closed, a failing pre-commit hook on Finish, then Cancel putting everything back;
 * - a merge started in another tool (`--state merging`): detected, resolved view, cancelled, its own stash untouched;
 * - assets (hidden in the page tree by default) in the preview, among the clean files and as whole-file conflicts.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppServices } from '../../src/services/types';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';
import { T, DEPLOY, GLOSSARY, BACKEND, DATA_MODEL, PIPELINE, ESCALATION, sessionOf, noSession, porcelain, typeEdit, divergeOn } from './mergeServices';

describe('a pull’s rebase replaced in another tool while the repository was closed (--state clean, FR-GIT-14)', () => {
  const PAGE = 'docs/team-notes.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  /** GitEdit's pull stops at the user's commit; then another tool aborts that rebase and rebases onto "feature". */
  async function pullThenReplace(n: number, close: (replace: () => void) => Promise<AppServices>): Promise<AppServices> {
    divergeOn(h, 'docs/deploy-guide', PAGE, `# Team notes\n\nFrom Priya, ${n}.\n`, `# Team notes\n\nFrom Maria, ${n}.\n`);
    const tool = join(h.dir, `feature-clone-${n}`);
    git(h.dir, ['clone', '--quiet', h.repo, tool]);
    git(tool, ['checkout', '--quiet', '-B', 'feature', 'HEAD~1']);
    writeFileSync(join(tool, PAGE), `# Team notes\n\nFrom the feature branch, ${n}.\n`);
    git(tool, ['add', '--', PAGE]);
    git(tool, ['commit', '--quiet', '--no-verify', '-m', 'docs: feature change']);
    git(h.repo, ['fetch', '--quiet', '--force', tool, 'feature:feature']);
    expect(await h.services.git.pull().result).toMatchObject({ pulled: 'conflicts' });
    await sessionOf(h.services, (x) => x.kind === 'rebase' && x.from === 'origin/docs/deploy-guide' && !x.startedElsewhere);
    return close(() => {
      git(h.repo, ['rebase', '--abort']);
      expect(() => git(h.repo, ['rebase', 'feature'])).toThrow(/Command failed/);
      expect(existsSync(join(h.repo, '.git', 'rebase-merge'))).toBe(true);
    });
  }

  /** The session and the git state's operation once they show the rebase onto "feature". */
  async function rebaseOntoFeature(services: AppServices) {
    const session = await sessionOf(services, (x) => x.kind === 'rebase' && x.from === 'feature');
    const operation = await until(() => {
      const op = services.git.state.get()?.operation;
      if (op?.kind !== 'rebase' || op.oursLabel !== 'feature') throw new Error('no rebase onto feature');
      return op;
    });
    return { session, operation };
  }

  it(
    'is a rebase started outside GitEdit.md once the repository is open again',
    async () => {
      const services = await pullThenReplace(1, async (replace) => {
        await h.services.repositories.close();
        replace();
        expect(await h.services.repositories.open(h.repo)).toMatchObject({ kind: 'opened' });
        return h.services;
      });
      const { session, operation } = await rebaseOntoFeature(services);
      expect(session).toMatchObject({ startedElsewhere: true, into: 'docs/deploy-guide' });
      expect(operation.startedByGitEdit).toBe(false);
      await services.merge.abort().result;
      await noSession(services);
      expect(existsSync(join(h.repo, '.git', 'rebase-merge'))).toBe(false);
    },
    T,
  );

  it(
    'is a rebase started outside GitEdit.md after the app restarted',
    async () => {
      const services = await pullThenReplace(2, async (replace) => (await h.restart(replace)).services);
      const { session, operation } = await rebaseOntoFeature(services);
      expect(session).toMatchObject({ startedElsewhere: true, into: 'docs/deploy-guide' });
      expect(operation.startedByGitEdit).toBe(false);
      await services.merge.abort().result;
      await noSession(services);
      expect(existsSync(join(h.repo, '.git', 'rebase-merge'))).toBe(false);
    },
    T,
  );
});

describe('assets in a merge, also while the page tree hides them (--state merge-ready)', () => {
  let h: GitHarness;
  /** main's version of pipeline.png (the branch has its own since "docs: explain the deploy pipeline"). */
  const theirsPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0x74, 0x68, 0x65, 0x69, 0x72, 0x73]);
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
    // Another clone's commit on main: a new image for Incident response, and a different pipeline.png (add/add).
    const wt = join(h.dir, 'main-wt');
    git(h.repo, ['worktree', 'add', '--quiet', wt, 'main']);
    for (const [path, bytes] of [
      [PIPELINE, theirsPng],
      [ESCALATION, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3])],
    ] as const) {
      mkdirSync(join(wt, path, '..'), { recursive: true });
      writeFileSync(join(wt, path), bytes);
    }
    git(wt, ['add', '--', PIPELINE, ESCALATION]);
    git(wt, ['commit', '--quiet', '--no-verify', '-m', 'docs: add the escalation chart']);
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'previews, lists and resolves them; Finish keeps the chosen version',
    async () => {
      expect(h.services.workspace.treeState.get().showAssets).toBe(false);
      const p = await h.services.merge.preview({ from: 'main', into: 'docs/deploy-guide' });
      expect(p.clean).toContainEqual({ title: 'escalation.png', path: ESCALATION, kind: 'asset', status: 'A' });
      expect(p.conflicted).toContainEqual({ title: 'pipeline.png', path: PIPELINE, kind: 'asset', conflictCount: 1 });

      expect(await h.services.merge.start({ from: 'main', into: 'docs/deploy-guide' }).result).toEqual({ conflicts: 4 });
      const s = await sessionOf(h.services, (x) => x.conflictsTotal === 4);
      expect(s.binaryConflicts).toEqual([
        expect.objectContaining({ path: PIPELINE, displayPath: 'guides/deploy.assets/pipeline.png', title: 'pipeline.png', kind: 'asset', resolution: null }),
      ]);
      // HEAD and MERGE_HEAD move: their URLs carry the token of the refs' version.
      expect(s.binaryConflicts[0]!.mine?.url).toMatch(/\/HEAD\/docs\/guides\/deploy\.assets\/pipeline\.png(\?v=[a-z0-9]+)?$/);
      expect(s.binaryConflicts[0]!.theirs?.url).toMatch(/pipeline\.png(\?v=[a-z0-9]+)?$/);
      expect(s.cleanPages).toContainEqual(
        expect.objectContaining({
          path: ESCALATION,
          displayPath: 'runbooks/incident-response.assets/',
          title: 'escalation.png',
          kind: 'asset',
          pagePath: 'docs/runbooks/incident-response.md',
          status: 'A',
        }),
      );
      // Grouped by page: the asset right after Incident response.
      const order = s.cleanPages.map((c) => c.path);
      expect(order.indexOf(ESCALATION)).toBe(order.indexOf('docs/runbooks/incident-response.md') + 1);

      const m = h.services.merge;
      for (const path of [DEPLOY, GLOSSARY]) for (const r of (await m.conflictedPage(path)).regions) await m.resolve(path, r.id, { kind: 'mine' });
      await expect(m.conflictedPage(PIPELINE)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      await m.resolve(PIPELINE, 'file', { kind: 'theirs' });
      const done = await sessionOf(h.services, (x) => x.conflictsResolved === 4);
      expect(done.binaryConflicts[0]!.resolution).toBe('theirs');
      await m.finish().result;
      await noSession(h.services);
      expect(Buffer.from(readFileSync(join(h.repo, PIPELINE))).equals(theirsPng)).toBe(true);
      expect(git(h.repo, ['ls-tree', '--name-only', 'HEAD', '--', ESCALATION]).trim()).toBe(ESCALATION);
    },
    T,
  );
});

describe('a merge GitEdit started that ends in another tool (--state merge-ready, D-36)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'puts the set-aside work back as its own change: the open page takes it without "changed outside" marks',
    async () => {
      const u = await typeEdit(h);
      const s = h.pages.sessions.get(u.path)!;
      expect(await h.services.merge.start({ from: 'main', into: 'docs/deploy-guide' }).result).toEqual({ conflicts: 3 });
      // The edit is set aside: the open page shows the file without it.
      await until(() => {
        if (s.text.includes(u.replace)) throw new Error('the open page still has the set-aside edit');
      });
      await until(() => {
        if (h.ctx.ownOperationRunning()) throw new Error('the start is still settling');
      });
      // Cancelled in a terminal: GitEdit puts the set-aside work back.
      git(h.repo, ['merge', '--abort']);
      await noSession(h.services);
      // Noticing the abort, applying the set-aside work and reloading the open page each wait on git and the watcher: a
      // few seconds alone, but more than until()'s 20 s twice on a loaded Windows machine running the whole suite.
      await until(() => {
        if (!s.text.includes(u.replace)) throw new Error('the set-aside edit is not back in the open page');
      }, 60_000);
      expect(readFileSync(join(h.repo, u.path), 'utf8')).toContain(u.replace);
      expect(git(h.repo, ['stash', 'list'])).not.toMatch(/GitEdit:/);
      // The user's own work, put back by GitEdit: not marked as changed outside GitEdit.md.
      expect(s.api.changeMarks!.get()).toEqual([]);
      expect(h.services.pages.changeMarks.get().has(u.path)).toBe(false);
    },
    T,
  );
});

describe('a merge into another branch that ends in another tool (--state merge-ready, FR-GIT-04)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const branch = () => git(h.repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();

  it(
    'switches back to the branch the work was set aside on before putting it back',
    async () => {
      const notes: string[] = [];
      h.services.notifications.subscribe((n) => notes.push(n.message));
      const before = porcelain(h);
      const backendBefore = readFileSync(join(h.repo, BACKEND), 'utf8');
      await h.services.merge.start({ from: 'docs/deploy-guide', into: 'docs/adr-template' }).result;
      await sessionOf(h.services, (x) => x.into === 'docs/adr-template');
      expect(branch()).toBe('docs/adr-template');
      await until(() => {
        if (h.ctx.ownOperationRunning()) throw new Error('the start is still settling');
      });
      // Cancelled in a terminal while the merge target is checked out.
      git(h.repo, ['merge', '--abort']);
      await noSession(h.services);
      await until(() => {
        if (git(h.repo, ['stash', 'list']).includes('GitEdit:')) throw new Error('the set-aside work is still in the stash');
      });
      expect(branch()).toBe('docs/deploy-guide');
      expect(porcelain(h)).toEqual(before);
      expect(readFileSync(join(h.repo, BACKEND), 'utf8')).toBe(backendBefore);
      expect(existsSync(join(h.repo, DATA_MODEL))).toBe(true);
      expect(git(h.repo, ['status', '--porcelain', '--untracked-files=no', '--', 'docs/'])).not.toMatch(/^(UU|AA|DU|UD)/m);
      expect(notes).toContain('The merge ended outside GitEdit.md. You are back on docs/deploy-guide with your set-aside changes.');
    },
    T,
  );

  it(
    'keeps the work in its stash when the user moved on to a third branch there',
    async () => {
      const notes: string[] = [];
      h.services.notifications.subscribe((n) => notes.push(n.message));
      await h.services.merge.start({ from: 'docs/deploy-guide', into: 'docs/adr-template' }).result;
      await sessionOf(h.services, (x) => x.into === 'docs/adr-template');
      await until(() => {
        if (h.ctx.ownOperationRunning()) throw new Error('the start is still settling');
      });
      // One command ends the merge and leaves for a third branch (a forced checkout drops the merge state).
      git(h.repo, ['checkout', '--force', '--quiet', 'main']);
      await noSession(h.services);
      const warning = await until(() => {
        const n = notes.find((m) => m.startsWith('The merge ended outside GitEdit.md. You are on main now.'));
        if (!n) throw new Error(`no warning yet: ${JSON.stringify(notes)}`);
        return n;
      });
      expect(warning).toContain('Your set-aside changes belong on docs/deploy-guide');
      expect(branch()).toBe('main');
      expect(porcelain(h)).toEqual([]);
      expect(git(h.repo, ['stash', 'list'])).toMatch(/GitEdit: merge docs\/deploy-guide into docs\/adr-template/);
    },
    T,
  );
});

describe('set-aside work put back while another app keeps git busy (--state merge-ready, B13, FR-GIT-12)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'says the work is back and keeps a copy of its stash when the index stays locked after putting it back',
    async () => {
      const notes: string[] = [];
      h.services.notifications.subscribe((n) => notes.push(n.message));
      // A staged change, so putting the work back has an index entry to write.
      git(h.repo, ['add', '--', BACKEND]);
      const before = porcelain(h);
      expect(before).toEqual(['?? docs/architecture/data-model.md', 'M  docs/architecture/backend.md']);
      const backendBefore = readFileSync(join(h.repo, BACKEND), 'utf8');
      expect(await h.services.merge.start({ from: 'main', into: 'docs/deploy-guide' }).result).toEqual({ conflicts: 3 });
      // Another app takes index.lock while the work is put back (stash apply on its copy of the index) and keeps it.
      const lock = join(h.repo, '.git', 'index.lock').replace(/\\/g, '/');
      writeFileSync(
        join(h.repo, '.git', 'hooks', 'post-index-change'),
        `#!/bin/sh\ncase "$GIT_INDEX_FILE" in *gitedit-apply-*) : > "${lock}" ;; esac\nexit 0\n`,
        { mode: 0o755 },
      );
      try {
        await h.services.merge.abort().result;
      } finally {
        rmSync(lock, { force: true });
        rmSync(join(h.repo, '.git', 'hooks', 'post-index-change'), { force: true });
      }
      await noSession(h.services);
      expect(notes).toContainEqual(
        expect.stringMatching(
          /^The set-aside changes are back in your files, but another app kept git busy, so git could not record which of them were staged\. A copy stays in the stash "GitEdit: Copy of changes that are back in your files \[[0-9a-f]+\]"\.$/,
        ),
      );
      // Nothing is lost and nothing came back staged that was not: the files have the work, the index is as before the
      // put back (the staged change shows unstaged), and the entry, staging included, stays as a copy.
      expect(porcelain(h)).toEqual([' M docs/architecture/backend.md', '?? docs/architecture/data-model.md']);
      expect(readFileSync(join(h.repo, BACKEND), 'utf8')).toBe(backendBefore);
      // Under a name no flow puts back again.
      expect(git(h.repo, ['stash', 'list', '--format=%gs']).trim()).toMatch(/^GitEdit: Copy of changes that are back in your files \[[0-9a-f]+\]$/);
    },
    T,
  );
});

describe('a merge in a repository that sets conflict-marker-size for its pages (--state merge-ready, FR-GIT-07, FR-GIT-11)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'shows the conflicts left open in the Result with the markers git wrote into the page, in their length',
    async () => {
      // Committed on the branch merged into, so git writes the merge's markers in that length.
      writeFileSync(join(h.repo, '.gitattributes'), '*.md conflict-marker-size=32\n');
      git(h.repo, ['add', '--', '.gitattributes']);
      git(h.repo, ['commit', '--quiet', '--no-verify', '-m', 'docs: longer conflict markers']);
      expect(await h.services.merge.start({ from: 'main', into: 'docs/deploy-guide' }).result).toEqual({ conflicts: 3 });
      await sessionOf(h.services, (x) => x.conflictsTotal === 3);
      expect(readFileSync(join(h.repo, DEPLOY), 'utf8')).toMatch(/^<{32} HEAD$/m);
      // Regression: the Result showed seven-character markers for the open regions, unlike the file git wrote.
      const page = await h.services.merge.conflictedPage(DEPLOY);
      expect(page.regions).toHaveLength(2);
      const long = (c: string, label: string) => `${c.repeat(32)} ${label}`;
      expect(page.resultText.match(/^<+ docs\/deploy-guide$/gm)).toEqual([long('<', 'docs/deploy-guide'), long('<', 'docs/deploy-guide')]);
      expect(page.resultText.match(/^>+ main$/gm)).toEqual([long('>', 'main'), long('>', 'main')]);
      expect(page.resultRanges).toHaveLength(2);
    },
    T,
  );
});

describe("git's lone marker lines in a page git reports as conflicted (--state merging, FR-GIT-03, FR-GIT-07)", () => {
  const OTHER = 'docs/team-notes.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merging');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'shows them as leftover lines in Read, the preview and the editor, and keeps them Markdown in a page that is not conflicted',
    async () => {
      await until(() => expect(h.services.git.changes.get()?.groups.conflicted.map((e) => e.path)).toContain(DEPLOY));
      // The opening line of the region deleted by hand: the rest is still git's (the page is not resolved yet).
      const text = '# Deploy to production\n\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> main\n';
      writeFileSync(join(h.repo, DEPLOY), text);
      writeFileSync(join(h.repo, OTHER), text);
      const kinds = async (path: string) => (await h.services.pages.view(path)).rendered.blocks.map((b) => b.kind);
      // Regression: `=======` made "From Priya." a heading, and only the closing line showed as git's.
      await until(async () => expect(await kinds(DEPLOY)).toEqual(['heading', 'paragraph', 'conflict']));
      const preview = await h.services.pages.render({ path: DEPLOY, text, variant: 'preview' });
      expect(preview.blocks.find((b) => b.kind === 'conflict')!.html).toContain('ge-conflict--leftover');
      // Not conflicted: a setext heading, and only the lone closing line is git's (the checks' rule, as before).
      await until(async () => expect(await kinds(OTHER)).toEqual(['heading', 'heading', 'paragraph', 'conflict']));
      // The editor gets the same facts (it shows the regions as atomic blocks, see mock-services.test.ts).
      const [mine, other] = [await h.services.pages.openEditor(DEPLOY), await h.services.pages.openEditor(OTHER)];
      expect([mine.conflictMarkers, other.conflictMarkers]).toEqual([{ conflicted: true }, { conflicted: false }]);
      // Resolved while its editor is open: the editor gets the new facts (regression: it kept the ones it opened with).
      let fired = 0;
      mine.conflictMarkersChanged!.subscribe(() => fired++);
      writeFileSync(join(h.repo, DEPLOY), '# Deploy to production\n\nFrom Maria.\n');
      await h.services.git.stage([DEPLOY]);
      await until(() => expect([mine.conflictMarkers, fired]).toEqual([{ conflicted: false }, 1]));
      await Promise.all([mine.close(), other.close()]);
    },
    T,
  );
});

describe('a pull stopped at your commit whose set-aside edit overlaps once it is finished (a rebase; --state clean, FR-GIT-03, FR-GIT-14)', () => {
  const PAGE = 'docs/team-notes.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const stashes = () => git(h.repo, ['stash', 'list', '--format=%H %gs']).split('\n').filter(Boolean);

  it(
    'drops the entry git kept the edit in once the page is sorted out and marked resolved',
    async () => {
      // Regression: git's `autostash` entry stayed in the stash list after the page was resolved.
      divergeOn(h, 'docs/deploy-guide', PAGE, '# Team notes\n\nFrom Priya.\n', '# Team notes\n\nFrom Maria.\n');
      writeFileSync(join(h.repo, PAGE), '# Team notes\n\nFrom Maria, not committed yet.\n');
      expect(await h.services.git.pull().result).toMatchObject({ pulled: 'conflicts' });
      await sessionOf(h.services, (x) => x.kind === 'rebase' && x.conflictsTotal === 1);
      const page = await h.services.merge.conflictedPage(PAGE);
      await h.services.merge.resolve(PAGE, page.regions[0]!.id, { kind: 'theirs' });
      await sessionOf(h.services, (x) => x.conflictsResolved === 1);
      await h.services.merge.finish().result;
      await noSession(h.services);
      // The edit went back over the teammate's line: both versions, and git's entry keeps the edit.
      const [entry] = stashes();
      expect(entry).toMatch(/^[0-9a-f]{40} autostash$/);
      const text = readFileSync(join(h.repo, PAGE), 'utf8');
      expect([text.includes('From Priya.'), text.includes('From Maria, not committed yet.')]).toEqual([true, true]);
      await h.services.git.refresh();
      await until(() => expect(h.services.git.changes.get()?.groups.conflicted.map((e) => e.path)).toEqual([PAGE]));
      await new Promise((r) => setTimeout(r, 600));
      expect(stashes()).toEqual([entry]);
      await h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, PAGE, new TextEncoder().encode('# Team notes\n\nFrom Maria, not committed yet.\n'));
      await h.services.git.refresh();
      await h.services.git.stage([PAGE]);
      await until(() => expect(stashes()).toEqual([]));
    },
    T,
  );
});
