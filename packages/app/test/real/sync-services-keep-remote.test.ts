// @vitest-environment node
/// <reference types="node" />
/**
 * Sync, Pull, Fetch and Push of the real git service against the design fixture's bare remote, in the situations a
 * remote puts a user in: a colleague changed the page being edited, the branch was deleted on the remote (a merged pull
 * request), the user's git settings allow fast-forward pulls only, a repository with no remote (FR-GIT-03, FR-GIT-12,
 * Q-18, D-36).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gitOutcomeToast } from '../../src/dialogs/branch/flow';
import { commitLabel, commitScope } from '../../src/screens/changes/model';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';
import { T, enc, colleagueCommit } from './syncServices';

describe('Sync’s overlap sorted out by keeping the remote’s version (FR-GIT-02, FR-GIT-03)', () => {
  const PAGE = 'docs/getting-started.md';
  const IMG = 'docs/images/diagram.png';
  const COPY = 'docs/images/diagram (mine).png';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const write = (path: string, data: string | Uint8Array) =>
    h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, path, typeof data === 'string' ? enc(data) : data);
  const form = () => {
    const s = commitScope(h.services.git.changes.get(), h.services.git.state.get()?.operation ?? null);
    return commitLabel(s.staged, s.unstaged);
  };
  const png = (seed: number) =>
    Uint8Array.from({ length: 64 }, (_, i) => (i < 8 ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][i]! : (seed * 31 + i * 7) & 0xff));
  // Regression: Commit all staged the file, which then matched the last commit, and git refused the empty commit, so
  // the user got "Nothing to commit" for a commit the form said would hold 1 file.
  const commitAll = async () => {
    expect(form()).toBe('Commit all 1 file');
    const out = await h.services.git.commit({ message: 'docs: sorted out', signoff: false, all: true }).result;
    expect(out).toMatchObject({ markedResolved: 1, sha: '', files: 0, pushed: false });
    expect(git(h.repo, ['status', '--porcelain'])).toBe('');
    await until(() => expect(h.services.git.changes.get()?.groups.conflicted).toEqual([]));
  };

  it(
    'a page: Commit all marks it resolved and says there was nothing to commit',
    async () => {
      await h.services.git.push().result;
      colleagueCommit(h, (other) => writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace('fresh laptop', 'new computer')));
      await write(PAGE, readFileSync(join(h.repo, PAGE), 'utf8').replace('fresh laptop', 'new machine'));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps' });
      await h.services.git.refresh();
      // Keep the colleague's version: the page is now as in the pulled commit.
      await write(PAGE, git(h.repo, ['show', `HEAD:${PAGE}`]));
      await h.services.git.refresh();
      await commitAll();
    },
    T,
  );

  it(
    'an image: keeping the remote’s by deleting the "(mine)" copy, Commit all marks it resolved',
    async () => {
      mkdirSync(join(h.repo, 'docs/images'), { recursive: true });
      writeFileSync(join(h.repo, IMG), png(1));
      git(h.repo, ['add', IMG]);
      git(h.repo, ['commit', '-q', '--no-verify', '-m', 'docs: image']);
      await h.services.git.refresh();
      await h.services.git.push().result;
      colleagueCommit(h, (other) => writeFileSync(join(other, IMG), png(2)));
      await write(IMG, png(3));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps', overlaps: [{ kind: 'copy' }] });
      rmSync(join(h.repo, COPY));
      await h.services.git.refresh();
      await commitAll();
    },
    T,
  );
});

describe('Commit & push after keeping the remote’s version of an overlap, with a commit of the user’s to push (FR-GIT-02, FR-GIT-03)', () => {
  const PAGE = 'docs/getting-started.md';
  const GLOSSARY = 'docs/glossary.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const write = (path: string, text: string) => h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, path, enc(text));

  it(
    'marks the page resolved and pushes the commit Sync held back',
    async () => {
      // Regression: the commit returned before the push, so the user's commit stayed unpushed and nothing said so.
      await h.services.git.push().result;
      colleagueCommit(h, (other) => writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace('fresh laptop', 'new computer')));
      writeFileSync(join(h.repo, GLOSSARY), `${readFileSync(join(h.repo, GLOSSARY), 'utf8')}\nMore words.\n`);
      git(h.repo, ['commit', '-q', '--no-verify', '-am', 'docs: glossary']);
      await h.services.git.refresh();
      await write(PAGE, readFileSync(join(h.repo, PAGE), 'utf8').replace('fresh laptop', 'new machine'));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps', pushed: 'skipped', ahead: 1 });
      await h.services.git.refresh();
      // Keep the colleague's version.
      await write(PAGE, git(h.repo, ['show', `HEAD:${PAGE}`]));
      await h.services.git.refresh();
      const out = await h.services.git.commit({ message: 'docs: sorted out', signoff: false, all: true, push: true }).result;
      expect(out).toMatchObject({ markedResolved: 1, sha: '', files: 0, pushed: true });
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
      expect(git(h.manifest.layout.remote, ['log', '-1', '--format=%s', 'docs/deploy-guide']).trim()).toBe('docs: glossary');
      await until(() => expect(h.services.git.state.get()?.upstream).toMatchObject({ ahead: 0, behind: 0 }));
    },
    T,
  );

  it(
    'with nothing to push, it pushes nothing',
    async () => {
      colleagueCommit(h, (other) => writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace('new computer', 'newer computer')));
      await write(PAGE, readFileSync(join(h.repo, PAGE), 'utf8').replace('new computer', 'new machine'));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps', ahead: 0 });
      await h.services.git.refresh();
      await write(PAGE, git(h.repo, ['show', `HEAD:${PAGE}`]));
      await h.services.git.refresh();
      const out = await h.services.git.commit({ message: 'docs: sorted out', signoff: false, all: true, push: true }).result;
      expect(out).toMatchObject({ markedResolved: 1, pushed: false });
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
    },
    T,
  );
});

describe('Sync while an image the user replaced was also replaced on the remote (FR-GIT-03)', () => {
  const IMG = 'docs/images/diagram.png';
  const COPY = 'docs/images/diagram (mine).png';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const png = (seed: number) =>
    Uint8Array.from({ length: 64 }, (_, i) => (i < 8 ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][i]! : (seed * 31 + i * 7) & 0xff));
  const disk = (path: string) => new Uint8Array(readFileSync(join(h.repo, path)));

  it(
    'keeps the user’s version next to it, says so, and Commit all does not drop it',
    async () => {
      mkdirSync(join(h.repo, 'docs/images'), { recursive: true });
      writeFileSync(join(h.repo, IMG), png(1));
      git(h.repo, ['add', IMG]);
      git(h.repo, ['commit', '-q', '--no-verify', '-m', 'docs: image']);
      await h.services.git.push().result;
      colleagueCommit(h, (other) => writeFileSync(join(other, IMG), png(2)));
      await h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, IMG, png(3));
      await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
      const before = h.services.git.state.get();
      const outcome = await h.services.git.sync().result;
      expect(outcome).toMatchObject({ pulled: 'overlaps', overlaps: [{ path: IMG, kind: 'copy', copy: { path: COPY, title: 'diagram (mine).png' } }] });
      expect(gitOutcomeToast('sync', outcome, before, h.services.git.state.get()).description).toBe(
        "Pulled the new commits. diagram.png now has the remote's version, and yours is next to it as diagram (mine).png: keep the one you want and delete the other.",
      );
      expect(disk(IMG)).toEqual(png(2));
      expect(disk(COPY)).toEqual(png(3));
      // Commit all before choosing one: nothing of the user's is lost.
      await h.services.git.refresh();
      await h.services.git.commit({ message: 'docs: image', signoff: false, all: true }).result;
      expect(new Uint8Array(execFileSync('git', ['show', `HEAD:${COPY}`], { cwd: h.repo }))).toEqual(png(3));
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
    },
    T,
  );
});

describe("Read and the preview with the repository's own conflict-marker-size (FR-GIT-07)", () => {
  const PAGE = 'docs/getting-started.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it("shows the region between git's markers of that length as its lines, not as a heading", async () => {
    // Regression: the render request never carried the attribute, so markers shorter than seven rendered as Markdown
    // (`===` made the remote's line a heading).
    writeFileSync(join(h.repo, '.gitattributes'), '*.md conflict-marker-size=3\n');
    const text = '# Getting started\n\n<<< Updated upstream\nFrom Priya.\n===\nFrom Maria.\n>>> Stashed changes\n';
    writeFileSync(join(h.repo, PAGE), text);
    await until(async () => {
      const v = await h.services.pages.view(PAGE);
      expect(v.rendered.blocks.map((b) => b.kind)).toEqual(['heading', 'conflict']);
    });
    const preview = await h.services.pages.render({ path: PAGE, text, variant: 'preview' });
    expect(preview.blocks.map((b) => b.kind)).toEqual(['heading', 'conflict']);
  }, 60_000);
});

describe('the stash entry git keeps the edits of Sync’s overlap in (FR-GIT-03)', () => {
  const PAGE = 'docs/getting-started.md';
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
  const write = (path: string, text: string) => h.ctx.host.remote.fsWriteFile(h.ctx.requireRepo().repoId, path, enc(text));
  /** The stash list, newest first: `<commit id> <message>`. */
  const stashes = () => git(h.repo, ['stash', 'list', '--format=%H %gs']).split('\n').filter(Boolean);
  /** Time for the app to act on what it saw (it must not drop the entry). */
  const settle = () => new Promise((r) => setTimeout(r, 600));
  /** The colleague's and the user's wording of the same words of the page: Sync overlaps. Returns git's new entry and the user's text. */
  const overlap = async (words: string, theirs: string, mine: string) => {
    colleagueCommit(h, (other) => writeFileSync(join(other, PAGE), readFileSync(join(other, PAGE), 'utf8').replace(words, theirs)));
    const text = readFileSync(join(h.repo, PAGE), 'utf8').replace(words, mine);
    await write(PAGE, text);
    await until(() => expect(h.services.git.changes.get()?.summary.changeCount).toBe(1));
    const before = new Set(stashes());
    expect(await h.services.git.sync().result).toMatchObject({ pulled: 'overlaps', overlaps: [{ path: PAGE }] });
    await h.services.git.refresh();
    await until(() => expect(h.services.git.changes.get()?.groups.conflicted.map((e) => e.path)).toEqual([PAGE]));
    const added = stashes().filter((s) => !before.has(s));
    expect(added).toEqual([expect.stringMatching(/^[0-9a-f]{40} autostash$/)]);
    return { autostash: added[0]!, mine: text };
  };

  it(
    'goes once the page is sorted out and marked resolved, not while it has both versions, and never the user’s own',
    async () => {
      // Regression: git's entry stayed in the stash list after the page was resolved, one more for every overlap.
      await h.services.git.push().result;
      const { autostash, mine } = await overlap('fresh laptop', 'new computer', 'new machine');
      // The user's own entry, stored in another tool after it: git's is no longer the newest.
      const message = 'On docs/deploy-guide: my own';
      const oid = git(h.repo, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', message]).trim();
      git(h.repo, ['update-ref', '--create-reflog', '-m', message, 'refs/stash', oid]);
      const own = `${oid} ${message}`;
      expect(stashes()).toEqual([own, autostash]);
      // Both versions still in the page: Mark resolved refuses, and the entry stays.
      await expect(h.services.git.stage([PAGE])).rejects.toMatchObject({ code: 'MERGE_CONFLICT', details: { reason: 'overlap' } });
      // Sorted out by hand but not marked resolved yet: still conflicted, the entry stays.
      await write(PAGE, mine);
      await h.services.git.refresh();
      await settle();
      expect(stashes()).toEqual([own, autostash]);
      // Mark resolved: git's entry goes, by its commit id; the user's stays.
      await h.services.git.stage([PAGE]);
      await until(() => expect(stashes()).toEqual([own]));
      await h.services.git.commit({ message: 'docs: my wording', signoff: false }).result;
      await h.services.git.push().result;
    },
    T,
  );

  it(
    'stays while git’s marker lines are in the page, also when another tool marked it resolved',
    async () => {
      const own = stashes();
      const { autostash, mine } = await overlap('your first merged change', 'your first change on the docs', 'your first change in the docs');
      git(h.repo, ['add', PAGE]);
      await h.services.git.refresh();
      await until(() => expect(h.services.git.changes.get()?.groups.conflicted).toEqual([]));
      await settle();
      expect(stashes()).toEqual([autostash, ...own]);
      // The markers go: so does the entry.
      await write(PAGE, mine);
      await until(() => expect(stashes()).toEqual(own));
      await h.services.git.commit({ message: 'docs: my wording', signoff: false, all: true }).result;
      await h.services.git.push().result;
    },
    T,
  );

  it(
    'goes when the sorted-out page is committed, also when it was sorted out while the app was closed',
    async () => {
      const own = stashes();
      const first = await overlap('the staging cluster', 'the test cluster', 'the staging environment');
      // Commit all once it is sorted out.
      await write(PAGE, first.mine);
      await h.services.git.commit({ message: 'docs: my wording', signoff: false, all: true }).result;
      await until(() => expect(stashes()).toEqual(own));
      await h.services.git.push().result;

      // Another overlap, sorted out and committed in another tool while the app is closed: the entry goes when it opens.
      const second = await overlap('after your first week', 'after a week', 'after your first month');
      expect(stashes()).toEqual([second.autostash, ...own]);
      const w = await h.restart(() => {
        writeFileSync(join(h.repo, PAGE), second.mine);
        git(h.repo, ['add', PAGE]);
        git(h.repo, ['commit', '-q', '--no-verify', '-m', 'docs: sorted out elsewhere']);
      });
      expect(w.opened.kind).toBe('opened');
      await until(() => expect(stashes()).toEqual(own));
    },
    T,
  );
});
