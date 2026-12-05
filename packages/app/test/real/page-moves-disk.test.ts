// @vitest-environment node
/// <reference types="node" />
/**
 * Open pages whose file moves, on a real disk (real git and the desktop host core; D-36, NFR-10):
 * - the AI renames an open page in letter case only, on a disk that ignores case (Windows, macOS): the page's session
 *   ends with the move, says where it went, and the page opened at the new spelling writes what is typed;
 * - a read-only page with an edit that could not be written is renamed: the page at the new name still has the edit and
 *   says that it is not saved.
 */
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runTool } from '@gitedit/ai';
import type { RelPath } from '@gitedit/platform';
import { createToolHost } from '../../src/services/ai/toolHost';
import type { AiEnvironment } from '../../src/services/ai/env';
import { createGitHarness, until, type GitHarness } from './gitHarness';

const T = 60_000;
const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';

let h: GitHarness;
beforeAll(async () => {
  h = await createGitHarness('clean');
}, 120_000);
afterAll(async () => {
  await h?.dispose();
}, 60_000);

/** A new page in the tree. */
async function newPage(path: string, text: string): Promise<void> {
  writeFileSync(join(h.repo, path), text);
  await until(async () => {
    if ((await h.services.workspace.resolveRoute(path)).kind !== 'page') throw new Error('not in the tree yet');
  });
}

describe.skipIf(!caseInsensitive)('the AI renames an open page in case only (FR-AI-24, NFR-10, D-36)', () => {
  const call = async (name: string, input: Record<string, unknown>) => {
    const host = createToolHost({
      services: () => h.services,
      env: { files: { assetUsers: async () => [] } } as unknown as AiEnvironment,
      appState: () => Promise.reject(new Error('not used')),
      diagram: () => null,
      noteImages: () => {},
    });
    const scope = { docsRoots: ['docs' as RelPath], wholeRepository: false, neverRead: [] };
    const r = await runTool(name, input, { host, scope, access: 'edit', caller: { kind: 'mcp', client: 'Claude Code' } });
    return { isError: r.isError, text: r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n') };
  };

  it(
    'the page follows to the new spelling, and what is typed there is written',
    async () => {
      // Regression: the page screen kept the ended session (its file still read under the old spelling), and what was
      // typed was dropped while the status said saved.
      const p = 'docs/adr/0051-Guide.md';
      const renamed = 'docs/adr/0051-guide.md';
      await newPage(p, '# Guide\n\nText.\n');
      const a = await h.services.pages.openEditor(p);
      expect(await call('move_page', { path: p, to: renamed })).toMatchObject({ isError: false });
      expect(a.state.get().movedTo).toBe(renamed);
      // The page screen follows: the old page closes, the new spelling opens.
      await a.close();
      const b = await h.services.pages.openEditor(renamed);
      expect(b.path).toBe(renamed);
      const t = b.initial.text;
      b.update({ edits: [{ from: t.length, to: t.length, insert: 'Typed after the rename.\n' }], text: `${t}Typed after the rename.\n` });
      expect(h.pages.sessions.get(renamed)).toBeDefined();
      await b.flush();
      await b.close();
      expect(readFileSync(join(h.repo, renamed), 'utf8')).toBe('# Guide\n\nText.\nTyped after the rename.\n');
      expect(h.errors).toEqual([]);
    },
    T,
  );
});

describe.skipIf(process.platform !== 'win32')('a read-only page renamed with an edit not written (D-36)', () => {
  it(
    'the page at the new name has the edit and says it is not saved; once writable it is written there',
    async () => {
      // Regression: the move wrote the edit once at the new name, and when that failed the edit was gone, with the
      // "Not saved" banner, and only the background error log heard of it.
      const p = 'docs/adr/0053-locked.md';
      const renamed = 'docs/adr/0053-renamed.md';
      await newPage(p, '# Locked\n\nText.\n');
      const a = await h.services.pages.openEditor(p);
      chmodSync(join(h.repo, p), 0o444);
      try {
        const t = a.initial.text;
        a.update({ edits: [{ from: t.length, to: t.length, insert: 'Unsaved line.\n' }], text: `${t}Unsaved line.\n` });
        await expect(a.flush()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
        // The tree's rename; the page follows to the new name.
        const plan = await h.services.workspace.plan({ kind: 'rename', target: p, newFileName: '0053-renamed.md', renameFile: true });
        await h.services.workspace.apply(plan.id);
        expect(a.state.get().movedTo).toBe(renamed);
        await a.close();
        const b = await h.services.pages.openEditor(renamed);
        expect(b.initial.text).toBe('# Locked\n\nText.\nUnsaved line.\n');
        await until(() => expect(b.state.get().error).toMatchObject({ code: 'PERMISSION_DENIED' }));
        chmodSync(join(h.repo, renamed), 0o644);
        await b.flush();
        await b.close();
        expect(readFileSync(join(h.repo, renamed), 'utf8')).toBe('# Locked\n\nText.\nUnsaved line.\n');
      } finally {
        for (const f of [p, renamed]) {
          try {
            chmodSync(join(h.repo, f), 0o644);
          } catch {
            // gone already
          }
        }
      }
    },
    T,
  );
});
