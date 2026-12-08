// @vitest-environment node
/// <reference types="node" />
/**
 * The real git and compare services against the design fixture (`tools/fixture-repo --state changes`) through the
 * desktop host core and real git: status bar state, the Changes board groups and diffs, stage / unstage / discard,
 * commit with the fixture's pre-commit hook, push / fetch / pull against the bare remote, branches, page history
 * with the rename, the commit picker data and Compare (board scenario `2e9c0aa..docs/deploy-guide`).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChangesView } from '../../src/services/types';
import { createGitHarness, git, shaOf, until, type GitHarness } from './gitHarness';
import { T, useSharedHarness } from './gitServices';

useSharedHarness();

describe('change marks follow the status: "Marked until you commit" (D-36)', () => {
  let m: GitHarness;
  beforeAll(async () => {
    m = await createGitHarness('changes');
  }, 120_000);
  afterAll(async () => {
    await m?.dispose();
  }, 60_000);

  const marked = () => m.services.pages.changeMarks.get();
  const AI = { ai: 'Claude Code', external: false };
  /** An AI edit of a page that is not open (opened, changed, written and closed, as the tool host does). */
  const aiEdit = async (path: string, edit: (text: string) => { from: number; to: number; insert: string }) => {
    const s = await m.services.pages.openEditor(path);
    s.applyAiEdit!([edit(s.initial.text)], { by: 'Claude Code' });
    await s.close();
    expect(marked().get(path)).toEqual(AI);
  };
  /** Holds the open pages' timed writes (a flush, a close or a git operation still writes). */
  const holdWrites = () => {
    const deps = m.ctx.deps as { writeDelayMs?: number; writeMaxWaitMs?: number };
    const before = { delay: deps.writeDelayMs, max: deps.writeMaxWaitMs };
    deps.writeDelayMs = 60_000;
    deps.writeMaxWaitMs = 60_000;
    return () => {
      deps.writeDelayMs = before.delay;
      deps.writeMaxWaitMs = before.max;
    };
  };
  const gone = (path: string) =>
    until(() => {
      if (marked().has(path)) throw new Error(`${path} is still marked`);
    });

  it(
    'Discard of a page the AI changed while it was closed drops its marks',
    async () => {
      const p = 'docs/guides/local-development.md';
      await aiEdit(p, () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      await m.services.git.discard([p]);
      await gone(p);
      expect(readFileSync(join(m.repo, p), 'utf8').startsWith('AI line.')).toBe(false);
    },
    T,
  );

  it(
    'Discard of an open page drops the marks also when the reload changes less than the AI edit did',
    async () => {
      const p = 'docs/glossary.md';
      const s = await m.services.pages.openEditor(p);
      const heading = /^# .*\n/m.exec(s.initial.text)!;
      // The AI rewrites the whole heading line, the discard's reload changes back one word of it.
      s.applyAiEdit!([{ from: heading.index, to: heading.index + heading[0].length, insert: heading[0].replace('# ', '# The ') }], { by: 'Claude Code' });
      await s.flush();
      expect(marked().get(p)).toEqual(AI);
      await m.services.git.discard([p]);
      await gone(p);
      expect(s.changeMarks!.get()).toEqual([]);
      await s.close();
    },
    T,
  );

  it(
    'a fresh AI edit keeps its mark while its write is pending',
    async () => {
      const release = holdWrites();
      try {
        const p = 'docs/runbooks/incident-response.md';
        const s = await m.services.pages.openEditor(p);
        s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
        // A status read while the file is still clean on disk.
        await m.services.git.refresh();
        expect(marked().get(p)).toEqual(AI);
        await s.close();
        await m.services.git.refresh();
        expect(marked().get(p)).toEqual(AI);
      } finally {
        release();
      }
    },
    T,
  );

  it(
    'History and Compare opened right after typing include the last edit',
    async () => {
      const release = holdWrites();
      try {
        const p = 'docs/runbooks/database-failover.md';
        const s = await m.services.pages.openEditor(p);
        const t = s.initial.text;
        s.update({ edits: [{ from: t.length, to: t.length, insert: 'Typed.\n' }], text: `${t}Typed.\n` });
        expect((await m.services.git.pageHistory(p)).entries[0]).toMatchObject({ kind: 'uncommitted', pendingSummary: 'Changed in the working tree' });
        const q = 'docs/architecture/web-client.md';
        const c = await m.services.pages.openEditor(q);
        const u = c.initial.text;
        c.update({ edits: [{ from: u.length, to: u.length, insert: 'Typed.\n' }], text: `${u}Typed.\n` });
        const cmp = await m.services.compare.open({ base: { kind: 'previous', path: q }, compare: { kind: 'workingTree' }, scope: q });
        expect(cmp.files.map((f) => f.path)).toEqual([q]);
        await s.close();
        await c.close();
      } finally {
        release();
      }
    },
    T,
  );

  it(
    'a commit keeps the marks of a page staged and changed again',
    async () => {
      const p = 'docs/guides/testing.md';
      await aiEdit(p, () => ({ from: 0, to: 0, insert: 'First AI line.\n\n' }));
      await m.services.git.stage([p]);
      await aiEdit(p, (t) => ({ from: t.length, to: t.length, insert: '\nSecond AI line.\n' }));
      await until(() => {
        const c = m.services.git.changes.get();
        if (!c?.groups.unstaged.some((e) => e.path === p) || !c.groups.staged.some((e) => e.path === p)) throw new Error('not staged and unstaged yet');
      });
      await m.services.git.commit({ message: 'Testing tips', signoff: false }).result;
      expect(git(m.repo, ['show', `HEAD:${p}`])).toContain('First AI line.');
      expect(marked().get(p)).toEqual(AI);
    },
    T,
  );

  it(
    'a deleted page loses its marks, so a new page at the same path starts unmarked',
    async () => {
      const p = 'docs/style-guide/writing.md';
      await aiEdit(p, () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      const plan = await m.services.workspace.plan({ kind: 'delete', targets: [p] });
      await m.services.workspace.apply(plan.id);
      await gone(p);
      writeFileSync(join(m.repo, p), '# Writing\n\nNew text.\n');
      const s = await m.services.pages.openEditor(p);
      expect(s.changeMarks!.get()).toEqual([]);
      await s.close();
    },
    T,
  );

  it(
    'a folder move takes the marks of the pages inside along and moves the pages open inside',
    async () => {
      mkdirSync(join(m.repo, 'docs/ops'), { recursive: true });
      writeFileSync(join(m.repo, 'docs/ops/notes.md'), '# Notes\n\nSome notes.\n');
      writeFileSync(join(m.repo, 'docs/ops/plan.md'), '# Plan\n\nThe plan.\n');
      git(m.repo, ['add', 'docs/ops']);
      git(m.repo, ['commit', '-q', '--no-verify', '-m', 'Ops pages', '--', 'docs/ops']);
      await until(async () => {
        if ((await m.services.workspace.resolveRoute('docs/ops/plan.md')).kind !== 'page') throw new Error('not in the tree yet');
      });
      await aiEdit('docs/ops/notes.md', () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      await aiEdit('docs/ops/plan.md', () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      const open = await m.services.pages.openEditor('docs/ops/plan.md');
      const plan = await m.services.workspace.plan({ kind: 'move', source: 'docs/ops', targetFolder: 'docs/guides' });
      const release = holdWrites();
      try {
        // Typed while the move runs: written at the new path.
        const t = open.initial.text;
        open.update({ edits: [{ from: t.length, to: t.length, insert: 'Typed.\n' }], text: `${t}Typed.\n` });
        await m.services.workspace.apply(plan.id);
        expect(marked().get('docs/guides/ops/notes.md')).toEqual(AI);
        expect(marked().get('docs/guides/ops/plan.md')).toEqual(AI);
        expect([...marked().keys()].some((k) => k.startsWith('docs/ops/'))).toBe(false);
        await until(() => {
          if (m.pages.sessions.has('docs/ops/plan.md')) throw new Error('the open page did not move');
          expect(readFileSync(join(m.repo, 'docs/guides/ops/plan.md'), 'utf8')).toContain('Typed.');
        });
        expect(existsSync(join(m.repo, 'docs/ops/plan.md'))).toBe(false);
      } finally {
        release();
        await open.close();
      }
    },
    T,
  );

  it(
    'a status read while a workspace edit moves a marked page keeps its marks (the edit carries them along)',
    async () => {
      // Regression: a read that ran while an apply was moving files saw the old paths deleted and dropped their marks
      // before the move could carry them to the new paths.
      mkdirSync(join(m.repo, 'docs/moving'), { recursive: true });
      writeFileSync(join(m.repo, 'docs/moving/notes.md'), '# Notes\n\nSome notes.\n');
      git(m.repo, ['add', 'docs/moving']);
      git(m.repo, ['commit', '-q', '--no-verify', '-m', 'Moving pages', '--', 'docs/moving']);
      const p = 'docs/moving/notes.md';
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      await aiEdit(p, () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      try {
        await m.ctx.workspaceEdit(async () => {
          renameSync(join(m.repo, p), join(m.repo, 'docs/moving/renamed.md'));
          await m.services.git.refresh();
          expect(marked().get(p)).toEqual(AI);
        });
      } finally {
        renameSync(join(m.repo, 'docs/moving/renamed.md'), join(m.repo, p));
      }
      expect(marked().get(p)).toEqual(AI);
    },
    T,
  );

  it(
    'a commit made outside GitEdit.md drops the marks of what it committed',
    async () => {
      const p = 'docs/getting-started.md';
      await aiEdit(p, () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      git(m.repo, ['commit', '-q', '--no-verify', '-m', 'Agent commit', '--', p]);
      await gone(p);
      expect(git(m.repo, ['show', `HEAD:${p}`])).toContain('AI line.');
    },
    T,
  );

  /**
   * Opens `path`, lets the AI change it and writes it, and waits until the watcher has reported the write. A delete
   * before that may never reach the page: @parcel/watcher (Linux) reports a file replaced by a rename (the page's atomic
   * write) as created, and a create and a delete in one batch window as nothing (FR-REPO-09).
   */
  const aiWritten = async (path: string) => {
    const s = await m.services.pages.openEditor(path);
    const reported = m.watcherReports(path);
    s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
    await s.flush();
    expect(marked().get(path)).toEqual(AI);
    await until(() => {
      if (m.watcherReports(path) === reported) throw new Error('the watcher has not reported the write yet');
    });
    return s;
  };

  /** Opens `path`, lets the AI change it, writes it and deletes the file on disk while the page stays open. */
  const deletedWhileOpen = async (path: string) => {
    const s = await aiWritten(path);
    // The write has been seen by git too before the file goes.
    await until(() => {
      if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === path)) throw new Error('not changed yet');
    });
    rmSync(join(m.repo, path));
    await until(() => {
      if (!s.state.get().deleted) throw new Error('not deleted yet');
    });
    // A status read while the page shows the file deleted on disk.
    await m.services.git.refresh();
    expect(marked().get(path)).toEqual(AI);
    return s;
  };

  it(
    'a page deleted on disk while open keeps its marks: "Put it back" writes the AI text back still marked',
    async () => {
      const p = 'docs/adr/0001-record-architecture-decisions.md';
      const s = await deletedWhileOpen(p);
      await s.putBack();
      await m.services.git.refresh();
      expect(readFileSync(join(m.repo, p), 'utf8').startsWith('AI line.')).toBe(true);
      expect(marked().get(p)).toEqual(AI);
      expect(s.changeMarks!.get()).toHaveLength(1);
      await s.close();
    },
    T,
  );

  it(
    'a page deleted on disk loses its marks when it is closed without "Put it back"',
    async () => {
      const p = 'docs/style-guide/links.md';
      const s = await deletedWhileOpen(p);
      await s.close();
      await gone(p);
      writeFileSync(join(m.repo, p), '# Links\n\nNew text.\n');
      const again = await m.services.pages.openEditor(p);
      expect(again.changeMarks!.get()).toEqual([]);
      await again.close();
    },
    T,
  );

  /**
   * Opens `path`, lets the AI change it and writes it, then deletes the file while the watcher's reports wait: git sees
   * the file gone before the open page does. A status read then keeps the marks, and the page shows the file deleted.
   */
  const deletedBeforeThePageKnows = async (path: string, seen: (c: ChangesView) => boolean) => {
    // Regression (flaky under load): git listed a new file before the AI's write already, so the file went within the
    // watcher's batch window after the write and the page never showed it deleted.
    const s = await aiWritten(path);
    await until(() => {
      if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === path)) throw new Error('not changed yet');
    });
    const release = m.holdWorkspaceEvents();
    try {
      rmSync(join(m.repo, path));
      await m.services.git.refresh();
      expect(seen(m.services.git.changes.get()!)).toBe(true);
      expect(s.state.get().deleted).toBe(false);
      expect(marked().get(path)).toEqual(AI);
    } finally {
      release();
    }
    await until(() => {
      if (!s.state.get().deleted) throw new Error('not deleted yet');
    });
    await m.services.git.refresh();
    expect(marked().get(path)).toEqual(AI);
    return s;
  };

  it(
    'a status read that sees an open page deleted before the page does keeps its marks',
    async () => {
      // Regression (flaky under load): git status showed the file deleted while the watcher had not reported it to the
      // open page yet, and the read dropped the marks: "Put it back" then wrote the AI text unmarked.
      const p = 'docs/adr/0002-use-postgres-for-events.md';
      const s = await deletedBeforeThePageKnows(p, (c) => c.groups.unstaged.some((e) => e.path === p && e.status === 'D'));
      await s.putBack();
      await m.services.git.refresh();
      expect(readFileSync(join(m.repo, p), 'utf8').startsWith('AI line.')).toBe(true);
      expect(marked().get(p)).toEqual(AI);
      await s.close();
    },
    T,
  );

  it(
    'a status read that no longer lists a new open page deleted on disk keeps its marks',
    async () => {
      // A new file is not deleted in the status, it is just not listed any more (as after a commit): the read asks the disk.
      const p = 'docs/adr/0004-new-decision.md';
      writeFileSync(join(m.repo, p), '# New decision\n\nText.\n');
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const s = await deletedBeforeThePageKnows(p, (c) => !c.groups.unstaged.some((e) => e.path === p));
      await s.putBack();
      await m.services.git.refresh();
      expect(marked().get(p)).toEqual(AI);
      await s.close();
      // Closed without a commit: the marks stay with the new file.
      await m.services.git.refresh();
      expect(marked().get(p)).toEqual(AI);
    },
    T,
  );

  it(
    "a page GitEdit deletes while it is open shows it deleted and loses its marks when it closes (the AI's delete_page)",
    async () => {
      // Regression: the workspace edit's own delete never reached the open page (its watcher events are echoes), so the
      // page did not show it deleted, every status read kept its marks for the file git showed gone, and closing it read
      // nothing: a new file at that path started marked.
      const p = 'docs/adr/0005-deleted-while-open.md';
      writeFileSync(join(m.repo, p), '# Deleted while open\n\nText.\n');
      git(m.repo, ['add', p]);
      git(m.repo, ['commit', '-q', '--no-verify', '-m', 'ADR 5', '--', p]);
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const s = await m.services.pages.openEditor(p);
      s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
      await s.flush();
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      const plan = await m.services.workspace.plan({ kind: 'delete', targets: [p] });
      await m.services.workspace.apply(plan.id);
      await until(() => {
        if (!s.state.get().deleted) throw new Error('the page does not show its file deleted');
      });
      // While the page offers "Put it back", the marks stay with its text.
      await m.services.git.refresh();
      expect(marked().get(p)).toEqual(AI);
      await s.close();
      await gone(p);
      writeFileSync(join(m.repo, p), '# Deleted while open\n\nNew text written by someone else.\n');
      await m.services.git.refresh();
      expect(marked().has(p)).toBe(false);
      const again = await m.services.pages.openEditor(p);
      expect(again.changeMarks!.get()).toEqual([]);
      await again.close();
    },
    T,
  );

  it(
    'Undo of a delete GitEdit made while the page was open brings the page back',
    async () => {
      const p = 'docs/adr/0006-undone-delete.md';
      writeFileSync(join(m.repo, p), '# Undone delete\n\nText.\n');
      git(m.repo, ['add', p]);
      git(m.repo, ['commit', '-q', '--no-verify', '-m', 'ADR 6', '--', p]);
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const s = await m.services.pages.openEditor(p);
      const plan = await m.services.workspace.plan({ kind: 'delete', targets: [p] });
      const applied = await m.services.workspace.apply(plan.id);
      await until(() => {
        if (!s.state.get().deleted) throw new Error('the page does not show its file deleted');
      });
      await m.services.workspace.undo(applied.id);
      await until(() => {
        if (s.state.get().deleted) throw new Error('the page still shows its file deleted');
      });
      // Typed after the Undo: written to the file that is back.
      const t = s.initial.text;
      s.update({ edits: [{ from: t.length, to: t.length, insert: 'Typed.\n' }], text: `${t}Typed.\n` });
      await s.flush();
      expect(readFileSync(join(m.repo, p), 'utf8')).toBe('# Undone delete\n\nText.\nTyped.\n');
      await s.close();
    },
    T,
  );

  it(
    'Discard of an open new page drops its marks: "Put it back" writes the discarded text unmarked',
    async () => {
      // Regression: the read after the discard kept the marks of the open page whose file the discard had trashed, as if
      // it were deleted outside GitEdit.md, so "Put it back" wrote the discarded AI text back still marked.
      for (const [p, staged] of [
        ['docs/adr/0007-discarded.md', false],
        ['docs/adr/0008-discarded-staged.md', true],
      ] as const) {
        writeFileSync(join(m.repo, p), '# Discarded\n\nText.\n');
        if (staged) git(m.repo, ['add', p]);
        await until(async () => {
          if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
        });
        const s = await m.services.pages.openEditor(p);
        s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
        await s.flush();
        expect(marked().get(p)).toEqual(AI);
        await m.services.git.discard([p], { includeStaged: staged });
        expect(existsSync(join(m.repo, p))).toBe(false);
        await gone(p);
        expect(s.changeMarks!.get()).toEqual([]);
        await until(() => {
          if (!s.state.get().deleted) throw new Error('the page does not show its file deleted');
        });
        await s.putBack();
        await m.services.git.refresh();
        expect(readFileSync(join(m.repo, p), 'utf8').startsWith('AI line.')).toBe(true);
        expect(marked().has(p)).toBe(false);
        expect(s.changeMarks!.get()).toEqual([]);
        await s.close();
      }
    },
    T,
  );

  it(
    'an open page whose file git sees gone loses its marks when it closes before the page heard of it',
    async () => {
      // Regression: the read kept the marks of the open page whose file was gone (the page would show it deleted soon),
      // and only a close of a page that showed it deleted read the status again: the marks outlived the page.
      const p = 'docs/architecture/backend.md';
      const s = await m.services.pages.openEditor(p);
      s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
      await s.flush();
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      const release = m.holdWorkspaceEvents();
      try {
        rmSync(join(m.repo, p));
        await m.services.git.refresh();
        expect(s.state.get().deleted).toBe(false);
        expect(marked().get(p)).toEqual(AI);
        // A slow watcher: the page closes before it reports the file gone.
        await s.close();
        await gone(p);
      } finally {
        release();
      }
    },
    T,
  );

  it(
    'AI edits of a changed page that is not open read the status once they pause, not after each close',
    async () => {
      // Regression: every close of a marked page read the status soon, so each AI edit of a page that was not open (the
      // tool host opens the page, writes the edit and closes it) ran a whole-repository status read, though no read had
      // kept its marks only because it was open.
      const p = 'docs/adr/0014-edited-by-ai.md';
      writeFileSync(join(m.repo, p), '# Edited by AI\n\nText.\n');
      git(m.repo, ['add', p]);
      git(m.repo, ['commit', '-q', '--no-verify', '-m', 'ADR 14', '--', p]);
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const edit = async (n: number) => {
        const s = await m.services.pages.openEditor(p);
        const t = s.initial.text;
        s.applyAiEdit!([{ from: t.length, to: t.length, insert: `AI line ${n}.\n` }], { by: 'Claude Code' });
        await s.flush();
        await s.close();
      };
      await edit(0);
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      const core = m.git.core;
      await core.settled();
      const before = core.stats().statusReads;
      for (let i = 1; i <= 6; i++) {
        await edit(i);
        await new Promise((r) => setTimeout(r, 400));
      }
      // Not a read per edit (one per close before; a stray watcher event may add one).
      expect(core.stats().statusReads - before).toBeLessThanOrEqual(1);
      // Once the edits pause, one read.
      await until(() => {
        if (core.stats().statusReads === before) throw new Error('no read after the edits yet');
      }, 10_000);
      await core.settled();
      expect(core.stats().statusReads - before).toBeLessThanOrEqual(2);
      expect(m.services.git.changes.get()!.groups.unstaged.find((e) => e.path === p)).toMatchObject({ added: 7 });
      expect(marked().get(p)).toEqual(AI);
    },
    T,
  );

  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
    'an open new page renamed outside GitEdit.md in case only keeps its marks under the new spelling (case-insensitive disks)',
    async () => {
      // Regression: the read compared the marked path with git's spelling of the file exactly, so the page, still open
      // and still a new file, lost its marks at every read (the disk finds the file under either spelling). Then the
      // marks stayed under the old spelling, which Changes, the page tree and a page opened from the tree never look up:
      // no AI dot, and the reopened page had no marks.
      const p = 'docs/adr/0013-Case.md';
      const renamed = 'docs/adr/0013-case.md';
      writeFileSync(join(m.repo, p), '# Case\n\nText.\n');
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const s = await m.services.pages.openEditor(p);
      s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
      await s.flush();
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      renameSync(join(m.repo, p), join(m.repo, renamed));
      await until(async () => {
        await m.services.git.refresh();
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === renamed)) throw new Error('not listed under its new name yet');
      });
      expect(s.state.get().deleted).toBe(false);
      // Under git's spelling, as Changes and the page tree list the file; the page open under the old one still shows them.
      expect(marked().get(renamed)).toEqual(AI);
      expect(marked().has(p)).toBe(false);
      expect(s.changeMarks!.get()).toHaveLength(1);
      // Kept while the open page writes again (under either spelling, the file is the same), and after it closes.
      const t = s.initial.text;
      s.update({ edits: [{ from: t.length, to: t.length, insert: 'Typed.\n' }], text: `${t}Typed.\n` });
      await s.flush();
      await s.close();
      await m.services.git.refresh();
      const listed = m.services.git.changes.get()!.groups.unstaged.find((e) => e.path.toLowerCase() === renamed)!.path;
      expect([...marked()].filter(([k]) => k.toLowerCase() === renamed)).toEqual([[listed, AI]]);
      expect((await m.services.workspace.resolveRoute(listed)).kind).toBe('page');
      // Opened again from the tree: the AI text is still marked.
      const again = await m.services.pages.openEditor(listed);
      expect(again.initial.text.startsWith('AI line.')).toBe(true);
      expect(again.changeMarks!.get()).toHaveLength(1);
      await again.close();
    },
    T,
  );

  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
    'a page still open under the old spelling after a case-only rename keeps the marks of an AI edit whose write is pending',
    async () => {
      // The marks moved to git's spelling while the page kept its own: the read must still find the open page, or a
      // commit outside GitEdit.md drops the marks of the AI edit that page is about to write.
      const p = 'docs/adr/0015-Pending.md';
      const renamed = 'docs/adr/0015-pending.md';
      writeFileSync(join(m.repo, p), '# Pending\n\nText.\n');
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const s = await m.services.pages.openEditor(p);
      s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
      await s.flush();
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      renameSync(join(m.repo, p), join(m.repo, renamed));
      await until(async () => {
        await m.services.git.refresh();
        if (!marked().has(renamed)) throw new Error('the marks did not follow the new spelling yet');
      });
      const release = holdWrites();
      try {
        const t = s.initial.text;
        s.applyAiEdit!([{ from: t.length, to: t.length, insert: 'Second AI line.\n' }], { by: 'Claude Code' });
        git(m.repo, ['add', '--', renamed]);
        git(m.repo, ['commit', '-q', '--no-verify', '-m', 'ADR 15', '--', renamed]);
        await m.services.git.refresh();
        expect(marked().get(renamed)).toEqual(AI);
      } finally {
        release();
      }
      await s.flush();
      await until(async () => {
        await m.services.git.refresh();
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === renamed)) throw new Error('the second edit is not listed yet');
      });
      expect(marked().get(renamed)).toEqual(AI);
      expect(s.changeMarks!.get()).toHaveLength(2);
      await s.close();
    },
    T,
  );

  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
    'an AI edit by the new spelling of a page still open under the old one after a case-only rename keeps its marks',
    async () => {
      // Regression: the marks moved to git's spelling while the page kept its own, and opening the file by its listed
      // name (the tool host's editPage, with the name the tree and list_files show) made a second session for the same
      // file with the same marks. The marks then followed that session's text, and the page open under the old spelling
      // took its write from disk with edits for its own, longer text: every mark of the file went.
      const p = 'docs/adr/0022-Shared.md';
      const renamed = 'docs/adr/0022-shared.md';
      writeFileSync(join(m.repo, p), '# Shared\n\nText.\n');
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const s = await m.services.pages.openEditor(p);
      s.applyAiEdit!([{ from: 0, to: 0, insert: 'AI line.\n\n' }], { by: 'Claude Code' });
      await s.flush();
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      renameSync(join(m.repo, p), join(m.repo, renamed));
      await until(async () => {
        await m.services.git.refresh();
        if (!marked().has(renamed)) throw new Error('the marks did not follow the new spelling yet');
      });
      expect(s.changeMarks!.get()).toHaveLength(1);
      // The AI edits the page by its listed name while the page stays open under the old one.
      const ai = await m.services.pages.openEditor(renamed);
      const t = ai.initial.text;
      const at = t.indexOf('# Shared');
      ai.applyAiEdit!([{ from: at, to: t.length, insert: 'Short.\n' }], { by: 'Claude Code', expect: t });
      await ai.flush();
      await ai.close();
      const edited = 'AI line.\n\nShort.\n';
      await until(() => {
        if (s.initial.text !== edited) throw new Error('the open page does not have the AI edit yet');
      });
      const ofFile = () => [...marked()].filter(([k]) => k.toLowerCase() === renamed).map(([, v]) => v);
      expect(ofFile()).toEqual([AI]);
      expect(s.changeMarks!.get().map((x) => [x.kind, x.from, x.to])).toEqual([['ai', 0, edited.length]]);
      // Kept while the page writes again, and after it closes.
      s.update({ edits: [{ from: edited.length, to: edited.length, insert: 'Typed.\n' }], text: `${edited}Typed.\n` });
      await s.flush();
      await s.close();
      await m.services.git.refresh();
      expect(ofFile()).toEqual([AI]);
      expect(readFileSync(join(m.repo, renamed), 'utf8')).toBe(`${edited}Typed.\n`);
    },
    T,
  );

  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
    'a page opened under its old spelling after a case-only rename outside GitEdit.md shows its marks',
    async () => {
      // Regression: the marks moved to git's spelling, and a page opened under the old one (Back to the page's earlier
      // route) got new, empty marks for the same file.
      const p = 'docs/adr/0023-Tree.md';
      const renamed = 'docs/adr/0023-tree.md';
      writeFileSync(join(m.repo, p), '# Tree\n\nText.\n');
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      await aiEdit(p, () => ({ from: 0, to: 0, insert: 'AI line.\n\n' }));
      await until(() => {
        if (!m.services.git.changes.get()?.groups.unstaged.some((e) => e.path === p)) throw new Error('not changed yet');
      });
      renameSync(join(m.repo, p), join(m.repo, renamed));
      await until(async () => {
        await m.services.git.refresh();
        if (!marked().has(renamed)) throw new Error('the marks did not follow the new spelling yet');
      });
      const s = await m.services.pages.openEditor(p);
      expect(s.initial.text.startsWith('AI line.')).toBe(true);
      expect(s.changeMarks!.get().map((x) => [x.kind, x.from, x.to])).toEqual([['ai', 0, 10]]);
      await s.close();
      expect(marked().get(renamed)).toEqual(AI);
    },
    T,
  );

  it.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
    'a page GitEdit.md renames in case only while its last write is on its way opens anew under the new spelling, and what is typed there is written',
    async () => {
      // Regression: the session moving away stayed in the table until its write landed, and under the case rules the new
      // spelling found it: the page screen following the rename revived it, the move then ended it, and everything typed
      // on the new page was dropped without a word.
      const p = 'docs/adr/0041-Case.md';
      const renamed = 'docs/adr/0041-case.md';
      writeFileSync(join(m.repo, p), '# Case\n\nText.\n');
      await until(async () => {
        if ((await m.services.workspace.resolveRoute(p)).kind !== 'page') throw new Error('not in the tree yet');
      });
      const a = await m.services.pages.openEditor(p);
      const moving = m.pages.sessions.get(p)!;
      const plan = await m.services.workspace.plan({ kind: 'rename', target: p, newFileName: '0041-case.md', renameFile: true });
      // A slow disk: the page's write is on its way while the rename lands.
      const ctx = m.ctx as { workspaceWorker: typeof m.ctx.workspaceWorker };
      const real = ctx.workspaceWorker;
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const savePage = async (...args: Parameters<typeof real.savePage>) => {
        await held;
        return real.savePage(...args);
      };
      ctx.workspaceWorker = new Proxy(real, { get: (target, key, receiver) => (key === 'savePage' ? savePage : Reflect.get(target, key, receiver)) });
      try {
        const t = a.initial.text;
        a.update({ edits: [{ from: t.length, to: t.length, insert: 'Typed before.\n' }], text: `${t}Typed before.\n` });
        const writing = a.flush();
        await m.services.workspace.apply(plan.id);
        // The page screen follows the rename: the old one closes, the new one opens the new spelling.
        const closing = a.close();
        const opening = m.services.pages.openEditor(renamed);
        release();
        await writing;
        await closing;
        const b = await opening;
        const now = b.initial.text;
        expect(now).toBe('# Case\n\nText.\nTyped before.\n');
        b.update({ edits: [{ from: now.length, to: now.length, insert: 'Typed after.\n' }], text: `${now}Typed after.\n` });
        expect(m.pages.sessions.get(renamed)).toBeDefined();
        expect(m.pages.sessions.get(renamed)).not.toBe(moving);
        await b.flush();
        await b.close();
        expect(readFileSync(join(m.repo, renamed), 'utf8')).toBe('# Case\n\nText.\nTyped before.\nTyped after.\n');
      } finally {
        release();
        ctx.workspaceWorker = real;
      }
    },
    T,
  );
});

describe('renames and conflicts in Changes (FR-GIT-01)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  const staged = (pred: (c: ChangesView) => boolean) =>
    until(() => {
      const c = r.services.git.changes.get();
      return c && pred(c) ? c : null;
    });

  it(
    'Revert of a staged rename brings the page back under its old name (not a deletion)',
    async () => {
      // Regression: the status was read for the new path only, so the rename looked like a new file: the page was
      // trashed and its old path stayed deleted.
      git(r.repo, ['mv', 'docs/guides/testing.md', 'docs/guides/tests.md']);
      await r.services.git.refresh();
      await staged((c) => c.groups.staged.some((e) => e.path === 'docs/guides/tests.md' && e.oldPath === 'docs/guides/testing.md'));
      await r.services.git.discard(['docs/guides/tests.md'], { includeStaged: true });
      expect(existsSync(join(r.repo, 'docs/guides/testing.md'))).toBe(true);
      expect(existsSync(join(r.repo, 'docs/guides/tests.md'))).toBe(false);
      expect(git(r.repo, ['status', '--porcelain'])).toBe('');
    },
    T,
  );

  it(
    'Unstage of one rename row unstages its old path too',
    async () => {
      // Regression: the old path's deletion stayed staged.
      git(r.repo, ['mv', 'docs/guides/testing.md', 'docs/guides/tests.md']);
      await r.services.git.refresh();
      await staged((c) => c.groups.staged.some((e) => e.path === 'docs/guides/tests.md'));
      await r.services.git.unstage(['docs/guides/tests.md']);
      expect(git(r.repo, ['diff', '--cached', '--name-only'])).toBe('');
      // Back as it was: the file under its old name, nothing staged.
      renameSync(join(r.repo, 'docs/guides/tests.md'), join(r.repo, 'docs/guides/testing.md'));
      await r.services.git.refresh();
    },
    T,
  );

  it(
    'a deleted page keeps its title in Changes, staged or not (titleOf too: commit message suggestions, merge views)',
    async () => {
      // Regression: the tree no longer has a deleted page, so Changes showed its file name ("local-development").
      const LOCAL = 'docs/guides/local-development.md';
      const INCIDENT = 'docs/runbooks/incident-response.md';
      git(r.repo, ['rm', '-q', '--', LOCAL]);
      rmSync(join(r.repo, INCIDENT));
      await r.services.git.refresh();
      const c = await until(() => {
        const x = r.services.git.changes.get();
        if (!x?.groups.staged.some((e) => e.path === LOCAL) || !x.groups.unstaged.some((e) => e.path === INCIDENT)) throw new Error('not listed yet');
        return x;
      });
      expect(c.groups.staged.find((e) => e.path === LOCAL)).toMatchObject({ status: 'D', title: 'Local development' });
      expect(c.groups.unstaged.find((e) => e.path === INCIDENT)).toMatchObject({ status: 'D', title: 'Incident response' });
      expect(r.git.core.titleOf(LOCAL)).toBe('Local development');
      git(r.repo, ['reset', '-q', '--', LOCAL]);
      git(r.repo, ['checkout', '--', LOCAL, INCIDENT]);
      await r.services.git.refresh();
      expect(git(r.repo, ['status', '--porcelain'])).toBe('');
    },
    T,
  );

  it(
    'Revert of a staged new file that is already gone from the disk only unstages it',
    async () => {
      writeFileSync(join(r.repo, 'docs/new.md'), '# New\n');
      git(r.repo, ['add', 'docs/new.md']);
      rmSync(join(r.repo, 'docs/new.md'));
      await r.services.git.refresh();
      // Regression: it failed with "does not exist" after it had unstaged the file.
      await r.services.git.discard(['docs/new.md'], { includeStaged: true });
      expect(git(r.repo, ['status', '--porcelain'])).toBe('');
    },
    T,
  );
});

describe('a page moved in GitEdit and not committed yet (History, FR-GIT-08, FR-GIT-09)', () => {
  let r: GitHarness;
  const OLD = 'docs/guides/deploy.md';
  const NEW = 'docs/reference/deploy.md';
  let before: string[] = [];
  beforeAll(async () => {
    r = await createGitHarness('clean');
    before = (await r.services.git.pageHistory(OLD)).entries.flatMap((e) => (e.kind === 'commit' && e.sha ? [e.sha] : []));
    const plan = await r.services.workspace.plan({ kind: 'move', source: OLD, targetFolder: 'docs/reference' });
    await r.services.workspace.apply(plan.id);
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  it(
    'History lists every earlier commit right after the move',
    async () => {
      // Staged as a rename (its relative links and the links to it in other pages are rewritten in the working tree).
      const line = git(r.repo, ['status', '--porcelain'])
        .split('\n')
        .find((l) => l.endsWith(`${OLD} -> ${NEW}`));
      expect(line?.[0]).toBe('R');
      // Regression: "This page has not been committed" until the move was committed.
      const view = await r.services.git.pageHistory(NEW);
      expect(view.entries[0]).toMatchObject({ kind: 'uncommitted', pathAtCommit: NEW, renamedFrom: OLD });
      const commits = view.entries.filter((e) => e.kind === 'commit');
      expect(before.length).toBeGreaterThan(2);
      expect(commits.map((e) => e.sha)).toEqual(before);
      expect(commits[0]).toMatchObject({ pathAtCommit: OLD });
    },
    T,
  );

  it(
    'Compare with previous version and time travel find the earlier versions',
    async () => {
      const s = await r.services.compare.open({ base: { kind: 'previous', path: NEW }, compare: { kind: 'workingTree' }, scope: NEW });
      expect(s.base.sha).toBe(before[0]);
      expect(s.files).toEqual([expect.objectContaining({ path: NEW, oldPath: OLD, status: 'R' })]);
      const rev = await r.services.pages.atRevision(NEW, before[1]!);
      expect(rev).toMatchObject({ path: NEW, pathAtRevision: OLD, sha: before[1] });
    },
    T,
  );

  it(
    'Restore this version reads a version from before the renames at its path then and writes it where the page is now',
    async () => {
      // Regression: "docs/... does not exist at <sha>" for every version from before a rename (git-live #2).
      const sha = shaOf(r.manifest, '91d4c3b');
      const then = git(r.repo, ['show', `${sha}:docs/deploy.md`]);
      expect(then).toContain('# ');
      await r.services.pages.restoreRevision(NEW, sha);
      expect(readFileSync(join(r.repo, NEW), 'utf8')).toBe(then);
      expect(existsSync(join(r.repo, 'docs/deploy.md'))).toBe(false);
      expect(existsSync(join(r.repo, OLD))).toBe(false);
    },
    T,
  );
});
