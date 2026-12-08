// @vitest-environment node
/// <reference types="node" />
/**
 * The real git and compare services against the design fixture (`tools/fixture-repo --state changes`) through the
 * desktop host core and real git: status bar state, the Changes board groups and diffs, stage / unstage / discard,
 * commit with the fixture's pre-commit hook, push / fetch / pull against the bare remote, branches, page history
 * with the rename, the commit picker data and Compare (board scenario `2e9c0aa..docs/deploy-guide`).
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitHarness, currentBranch, git, until, type GitHarness } from './gitHarness';
import { T, paths, useSharedHarness } from './gitServices';

useSharedHarness();

describe('Stage all during a merge (FR-GIT-07)', () => {
  let m: GitHarness;
  beforeAll(async () => {
    m = await createGitHarness('merging');
  }, 120_000);
  afterAll(async () => {
    await m?.dispose();
  }, 60_000);

  it(
    'leaves the files with conflicts alone: staging one would mark it resolved with its markers',
    async () => {
      await m.services.git.refresh();
      const before = await until(() => {
        const c = m.services.git.changes.get();
        return c && c.groups.conflicted.length > 0 ? c : null;
      });
      const conflicted = before!.groups.conflicted.map((e) => e.path);
      await m.services.git.stageAll();
      // Regression: they were staged, so git saw them resolved, markers and all.
      const unmerged = git(m.repo, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      expect(unmerged.sort()).toEqual([...conflicted].sort());
    },
    T,
  );
});

describe('Stage all with conflicts and no merge or pull in progress (FR-GIT-01, FR-GIT-07)', () => {
  const GLOSSARY = 'docs/glossary.md';
  const NEW = 'docs/new-page.md';
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'marks a file resolved once its conflict markers are gone, and leaves it alone while they remain',
    async () => {
      // A teammate changed the glossary; the user changed it too without committing, and added a page.
      const other = join(r.dir, 'teammate');
      git(r.dir, ['clone', '--quiet', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      const base = readFileSync(join(other, GLOSSARY), 'utf8');
      writeFileSync(join(other, GLOSSARY), `${base}\nFrom Priya.\n`);
      git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-am', 'docs: teammate change']);
      git(other, ['push', '--quiet', 'origin', 'docs/deploy-guide']);
      writeFileSync(join(r.repo, GLOSSARY), `${base}\nFrom Maria.\n`);
      writeFileSync(join(r.repo, NEW), '# New page\n');
      // Pull sets the edit aside and cannot put it back cleanly: a conflict with no merge or rebase in progress, which
      // the merge screen does not take (and Revert refuses), so Stage all is how it gets marked resolved.
      await r.services.git.pull().result;
      const c = await until(() => {
        const x = r.services.git.changes.get();
        if (!x?.groups.conflicted.some((e) => e.path === GLOSSARY) || !x.groups.unstaged.some((e) => e.path === NEW)) throw new Error('not listed yet');
        return x;
      });
      expect(paths(c, 'conflicted')).toEqual([GLOSSARY]);
      expect(r.services.git.state.get()?.operation).toBeNull();
      const unmerged = () => git(r.repo, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      const staged = () => git(r.repo, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort();

      // The markers are still in it: staging it would mark it resolved with them.
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([GLOSSARY]);
      expect(staged()).toContain(NEW);

      // Fixed in the editor: Stage all marks it resolved.
      writeFileSync(join(r.repo, GLOSSARY), `${base}\nFrom Priya.\nFrom Maria.\n`);
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([]);
      expect(staged()).toEqual([GLOSSARY, NEW].sort());
    },
    T,
  );
});

describe('Commit all with conflicts another git tool left and no operation in progress (FR-GIT-01, FR-GIT-14, FR-CHECK-18)', () => {
  const PAGE = 'docs/getting-started.md';
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
    // Only the app stops the commit (the design fixture's hook would too).
    rmSync(join(r.repo, '.git', 'hooks', 'pre-commit'), { force: true });
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'a squash merge with conflicts made in a terminal: Commit all does not commit git’s markers',
    async () => {
      // Regression: every conflict with no operation in progress was taken to be labelled as a stash's, so git's
      // `<<<<<<< HEAD` / `>>>>>>> feature` lines counted as page text and Commit all committed them.
      const branch = currentBranch(r.repo);
      git(r.repo, ['checkout', '-q', '-b', 'feature']);
      writeFileSync(join(r.repo, PAGE), readFileSync(join(r.repo, PAGE), 'utf8').replace('fresh laptop', 'new computer'));
      git(r.repo, ['commit', '-q', '--no-verify', '-am', 'feature']);
      git(r.repo, ['checkout', '-q', branch]);
      writeFileSync(join(r.repo, PAGE), readFileSync(join(r.repo, PAGE), 'utf8').replace('fresh laptop', 'new machine'));
      git(r.repo, ['commit', '-q', '--no-verify', '-am', 'mine']);
      expect(() => git(r.repo, ['merge', '--squash', 'feature'])).toThrow(/Command failed/);
      await r.services.git.refresh();
      await until(() => expect(r.services.git.changes.get()?.groups.conflicted.map((e) => e.path)).toEqual([PAGE]));
      expect(r.services.git.state.get()?.operation ?? null).toBeNull();
      const err = await r.services.git.commit({ message: 'squash', signoff: false, all: true }).result.catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'MERGE_CONFLICT' });
      expect(git(r.repo, ['log', '-1', '--format=%s']).trim()).toBe('mine');
      expect(git(r.repo, ['status', '--porcelain'])).toBe(`UU ${PAGE}\n`);
    },
    T,
  );
});

describe('Stage all with a conflict in a page that is not UTF-8 and no merge or pull in progress (FR-GIT-01, FR-GIT-07)', () => {
  const LEGACY = 'docs/legacy.md';
  const NEW = 'docs/new-page.md';
  const latin1 = (text: string) => Buffer.from(text, 'latin1');
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'leaves a Latin-1 page alone while git’s conflict markers are in it, and marks it resolved once they are gone',
    async () => {
      // A Latin-1 page ("é" is 0xE9, not UTF-8): git merges it as text and writes its markers into it, but GitEdit
      // opens it read-only, so the user cannot remove them in the app before pressing Stage all for other changes.
      writeFileSync(join(r.repo, LEGACY), latin1('# Caf\xe9\n\nbase\n'));
      git(r.repo, ['add', '--', LEGACY]);
      git(r.repo, ['commit', '--quiet', '--no-verify', '-m', 'docs: legacy page']);
      git(r.repo, ['push', '--quiet', '--no-verify', 'origin', 'docs/deploy-guide']);
      const other = join(r.dir, 'teammate');
      git(r.dir, ['clone', '--quiet', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      writeFileSync(join(other, LEGACY), latin1('# Caf\xe9\n\nFrom Priya.\n'));
      git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-am', 'docs: teammate change']);
      git(other, ['push', '--quiet', 'origin', 'docs/deploy-guide']);
      writeFileSync(join(r.repo, LEGACY), latin1('# Caf\xe9\n\nFrom Maria.\n'));
      writeFileSync(join(r.repo, NEW), '# New page\n');
      // Pull sets the edit aside and cannot put it back cleanly: a conflict with no merge or rebase in progress.
      await r.services.git.pull().result;
      await until(() => {
        const x = r.services.git.changes.get();
        if (!x?.groups.conflicted.some((e) => e.path === LEGACY) || !x.groups.unstaged.some((e) => e.path === NEW)) throw new Error('not listed yet');
        return x;
      });
      expect(r.services.git.state.get()?.operation).toBeNull();
      const onDisk = readFileSync(join(r.repo, LEGACY), 'latin1');
      expect(onDisk).toMatch(/^<{7} /m);
      expect(onDisk).toMatch(/^>{7} /m);
      const unmerged = () => git(r.repo, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      const staged = () => git(r.repo, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort();

      // Regression: it was staged with its markers (marked resolved), and the next commit would have committed them.
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([LEGACY]);
      expect(staged()).toContain(NEW);

      // Fixed in another editor (still Latin-1): Stage all marks it resolved.
      writeFileSync(join(r.repo, LEGACY), latin1('# Caf\xe9\n\nFrom Priya.\nFrom Maria.\n'));
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([]);
      expect(staged()).toEqual([LEGACY, NEW].sort());
    },
    T,
  );
});

describe('Stage all with a conflict in a UTF-16 page (working-tree-encoding) and no merge or pull in progress (FR-GIT-01, FR-GIT-07)', () => {
  const LEGACY = 'docs/legacy.md';
  const NEW = 'docs/new-page.md';
  const utf16le = (text: string) => Buffer.from(text, 'utf16le');
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'leaves a UTF-16 page without a BOM alone while git’s conflict markers are in it, and marks it resolved once they are gone',
    async () => {
      // git merges the page in its UTF-8 form as text and writes it back, markers included, in UTF-16LE: its NUL bytes
      // make it look binary, and GitEdit cannot open it (no BOM), so the user cannot remove the markers in the app.
      writeFileSync(join(r.repo, '.gitattributes'), `${LEGACY} working-tree-encoding=UTF-16LE\n`);
      writeFileSync(join(r.repo, LEGACY), utf16le('# Legacy\n\nbase\n'));
      git(r.repo, ['add', '--', '.gitattributes', LEGACY]);
      git(r.repo, ['commit', '--quiet', '--no-verify', '-m', 'docs: legacy page']);
      git(r.repo, ['push', '--quiet', '--no-verify', 'origin', 'docs/deploy-guide']);
      const other = join(r.dir, 'teammate');
      git(r.dir, ['clone', '--quiet', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      writeFileSync(join(other, LEGACY), utf16le('# Legacy\n\nFrom Priya.\n'));
      git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-am', 'docs: teammate change']);
      git(other, ['push', '--quiet', 'origin', 'docs/deploy-guide']);
      writeFileSync(join(r.repo, LEGACY), utf16le('# Legacy\n\nFrom Maria.\n'));
      writeFileSync(join(r.repo, NEW), '# New page\n');
      // Pull sets the edit aside and cannot put it back cleanly: a conflict with no merge or rebase in progress.
      await r.services.git.pull().result;
      await until(() => {
        const x = r.services.git.changes.get();
        if (!x?.groups.conflicted.some((e) => e.path === LEGACY) || !x.groups.unstaged.some((e) => e.path === NEW)) throw new Error('not listed yet');
        return x;
      });
      expect(r.services.git.state.get()?.operation).toBeNull();
      const onDisk = readFileSync(join(r.repo, LEGACY));
      expect(onDisk.includes(0)).toBe(true);
      expect([onDisk[0], onDisk[1]]).not.toEqual([0xff, 0xfe]);
      expect(onDisk.toString('utf16le')).toMatch(/^<{7} /m);
      expect(onDisk.toString('utf16le')).toMatch(/^>{7} /m);
      const unmerged = () => git(r.repo, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      const staged = () => git(r.repo, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort();

      // Regression: it was taken for binary, so for free of markers, and staged with them (marked resolved).
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([LEGACY]);
      expect(staged()).toContain(NEW);

      // Fixed in another editor (still UTF-16LE): Stage all marks it resolved.
      writeFileSync(join(r.repo, LEGACY), utf16le('# Legacy\n\nFrom Priya.\nFrom Maria.\n'));
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([]);
      expect(staged()).toEqual([LEGACY, NEW].sort());
    },
    T,
  );
});

describe.each([
  [32, 'longer'],
  [3, 'shorter'],
])('Stage all with a conflict in a page with conflict-marker-size=%i (%s markers) and no merge or pull in progress (FR-GIT-01, FR-GIT-07)', (size) => {
  const LEGACY = 'docs/legacy.md';
  const NEW = 'docs/new-page.md';
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'leaves the page alone while git’s markers of that length are in it, and marks it resolved once they are gone',
    async () => {
      // git documents the attribute for files with `=======` lines of their own, which is what a Markdown setext
      // heading underline is: it writes markers of that length instead of seven characters.
      writeFileSync(join(r.repo, '.gitattributes'), `*.md conflict-marker-size=${size}\n`);
      writeFileSync(join(r.repo, LEGACY), '# Legacy\n\nbase\n');
      git(r.repo, ['add', '--', '.gitattributes', LEGACY]);
      git(r.repo, ['commit', '--quiet', '--no-verify', '-m', 'docs: legacy page']);
      git(r.repo, ['push', '--quiet', '--no-verify', 'origin', 'docs/deploy-guide']);
      const other = join(r.dir, 'teammate');
      git(r.dir, ['clone', '--quiet', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      writeFileSync(join(other, LEGACY), '# Legacy\n\nFrom Priya.\n');
      git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-am', 'docs: teammate change']);
      git(other, ['push', '--quiet', 'origin', 'docs/deploy-guide']);
      writeFileSync(join(r.repo, LEGACY), '# Legacy\n\nFrom Maria.\n');
      writeFileSync(join(r.repo, NEW), '# New page\n');
      // Pull sets the edit aside and cannot put it back cleanly: a conflict with no merge or rebase in progress.
      await r.services.git.pull().result;
      await until(() => {
        const x = r.services.git.changes.get();
        if (!x?.groups.conflicted.some((e) => e.path === LEGACY) || !x.groups.unstaged.some((e) => e.path === NEW)) throw new Error('not listed yet');
        return x;
      });
      expect(r.services.git.state.get()?.operation).toBeNull();
      const onDisk = readFileSync(join(r.repo, LEGACY), 'utf8');
      expect(onDisk).toMatch(new RegExp(`^<{${size}} `, 'm'));
      expect(onDisk).toMatch(new RegExp(`^>{${size}} `, 'm'));
      const unmerged = () => git(r.repo, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      const staged = () => git(r.repo, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort();

      // Regression: only markers of exactly seven characters were looked for, then (the attribute not read) seven or
      // more, so it was staged with its markers (marked resolved), and the next commit would have committed them.
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([LEGACY]);
      expect(staged()).toContain(NEW);

      // Fixed in the editor: Stage all marks it resolved.
      writeFileSync(join(r.repo, LEGACY), '# Legacy\n\nFrom Priya.\nFrom Maria.\n');
      await r.services.git.stageAll();
      expect(unmerged()).toEqual([]);
      expect(staged()).toEqual([LEGACY, NEW].sort());
    },
    T,
  );
});

describe('Stage all with a conflict in a binary file too large for a string and no merge or pull in progress (FR-GIT-01, FR-GIT-07)', () => {
  const ASSET = 'docs/assets/demo.mp4';
  const NEW = 'docs/new-page.md';
  /** V8's longest string, in characters. */
  const MAX_STRING_LENGTH = 0x1fffffe8;
  /** While set, the window reads the asset as these bytes (writing half a gigabyte to the disk is too slow for a test). */
  let large: Uint8Array | null = null;
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean', {
      hostCalls: (real) => ({
        fsReadFile: (repoId, path, o) => (large && path === ASSET ? Promise.resolve(large) : real.fsReadFile(repoId, path, o)),
      }),
    });
  }, 120_000);
  afterAll(async () => {
    large = null;
    await r?.dispose();
  }, 60_000);

  it(
    'stages the other changes, and marks the file resolved: it holds no conflict markers',
    async () => {
      const video = (take: number) => {
        const bytes = Buffer.alloc(4096);
        bytes.write('\0\0\0\x18ftypisom', 0, 'latin1');
        bytes[100] = take;
        return bytes;
      };
      mkdirSync(join(r.repo, 'docs/assets'), { recursive: true });
      writeFileSync(join(r.repo, ASSET), video(1));
      git(r.repo, ['add', '--', ASSET]);
      git(r.repo, ['commit', '--quiet', '--no-verify', '-m', 'docs: demo video']);
      git(r.repo, ['push', '--quiet', '--no-verify', 'origin', 'docs/deploy-guide']);
      const other = join(r.dir, 'teammate');
      git(r.dir, ['clone', '--quiet', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      writeFileSync(join(other, ASSET), video(2));
      git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-am', 'docs: new take']);
      git(other, ['push', '--quiet', 'origin', 'docs/deploy-guide']);
      writeFileSync(join(r.repo, ASSET), video(3));
      writeFileSync(join(r.repo, NEW), '# New page\n');
      // Pull sets the edit aside and cannot put it back cleanly: a conflict with no merge or rebase in progress.
      await r.services.git.pull().result;
      await until(() => {
        const x = r.services.git.changes.get();
        if (!x?.groups.conflicted.some((e) => e.path === ASSET) || !x.groups.unstaged.some((e) => e.path === NEW)) throw new Error('not listed yet');
        return x;
      });
      expect(r.services.git.state.get()?.operation).toBeNull();
      const unmerged = () => git(r.repo, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      const staged = () => git(r.repo, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort();
      expect(unmerged()).toEqual([ASSET]);

      // Regression: the file was read into one string to look for the markers, which threw for a file larger than a
      // string can hold, so Stage all staged nothing (and froze the window for smaller ones).
      large = new Uint8Array(MAX_STRING_LENGTH + 8);
      large.set(video(2));
      try {
        await r.services.git.stageAll();
      } finally {
        large = null;
      }
      expect(unmerged()).toEqual([]);
      expect(staged()).toContain(NEW);
    },
    T,
  );
});

describe('Compare with previous version of a page with one saved version (FR-DIFF-02, FR-GIT-08)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'compares with the version before the page was added, so the page shows as new',
    async () => {
      const page = 'docs/onboarding-checklist.md';
      writeFileSync(join(r.repo, page), '# Onboarding checklist\n\n- Laptop\n- Accounts\n');
      git(r.repo, ['add', '-A']);
      git(r.repo, ['commit', '-q', '--no-verify', '-m', 'docs: add onboarding checklist']);
      const parent = git(r.repo, ['rev-parse', 'HEAD~1']).trim();
      await r.services.git.refresh();
      const s = await r.services.compare.open({ base: { kind: 'previous', path: page }, compare: { kind: 'workingTree' }, scope: page });
      expect(s.base).toMatchObject({ label: 'Before this page was added', sha: parent });
      expect(s.files).toEqual([expect.objectContaining({ path: page, status: 'A' })]);
    },
    T,
  );
});

describe('temporary save files in Changes and commits (NFR-05, FR-GIT-01, FR-GIT-02)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'leaves out a save that never finished (.~gitedit-*.tmp): not listed, not in the suggested message, not committed',
    async () => {
      // A crash or power loss during a save leaves the temp file next to the page.
      writeFileSync(join(r.repo, 'docs', '.~gitedit-0123456789ab.tmp'), '# Getting started\n\nHalf-written page.\n');
      const page = 'docs/glossary.md';
      await r.ctx.host.remote.fsWriteFile(r.ctx.requireRepo().repoId, page, new TextEncoder().encode(`${readFileSync(join(r.repo, page), 'utf8')}\nMore.\n`));
      await r.services.git.refresh();
      const c = await until(() => {
        const v = r.services.git.changes.get();
        if (!v || v.summary.changeCount === 0) throw new Error('no changes yet');
        return v;
      });
      expect(paths(c, 'unstaged')).toEqual([page]);
      expect(c.summary).toEqual({ changeCount: 1, pageCount: 1 });
      expect((await r.services.git.commitContext()).suggestedMessage).not.toMatch(/gitedit/);
      await r.services.git.commit({ message: 'docs: my edits', signoff: false, all: true }).result;
      expect(git(r.repo, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe(page);
    },
    T,
  );
});
