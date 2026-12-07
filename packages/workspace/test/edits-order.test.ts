/**
 * Custom order after drag and drop in front matter mode (FR-TREE-04, FR-TREE-05): what the tree shows after a drop is
 * where the page was dropped, and a drop that cannot be kept changes no file.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { applyEdits, decode, type TextEdit } from '@gitedit/text';
import { createMemoryFileSystem, createMemoryGitRepo, type FileOp, type WorkspaceEdit } from '../src/index';
import { applyAndRefresh, createHarness, type Harness } from './edits-harness';

const FRONTMATTER_CONFIG = 'version: 1\nspaces:\n  - name: Docs\n    root: docs\npages:\n  order: frontmatter\n';

async function harness(files: Record<string, string | Uint8Array>): Promise<Harness> {
  const fs = createMemoryFileSystem(files);
  const git = createMemoryGitRepo(fs);
  await git.commitAll('initial');
  return createHarness({ fs, git });
}
const opsOf = (e: WorkspaceEdit) => e.ops.map((o) => (o.op === 'move' ? `move ${o.from} -> ${o.to}` : `${o.op} ${o.path}`));
const childNames = (h: Harness, folder: string) => {
  const n = h.tree.nodes.get(`${folder}/`)!;
  return n.children.title.map((id) => h.tree.nodes.get(id)!.name);
};
/** The text a planned edit op produces, read from where the file is before the edit (`origin`). */
async function editedText(h: Harness, e: WorkspaceEdit, path: string, origin = path): Promise<string> {
  const op = e.ops.find((o): o is Extract<FileOp, { op: 'edit' }> => o.op === 'edit' && o.path === path);
  if (!op) throw new Error(`no edit for ${path}: ${opsOf(e).join(', ')}`);
  return applyEdits(decode(await h.fs.readFile(origin)).text, op.edits as TextEdit[]);
}

describe('a page dropped into another folder (front matter order, FR-TREE-04, FR-TREE-05)', () => {
  const files = {
    '.gitedit/config.yml': FRONTMATTER_CONFIG,
    'docs/guides/README.md': '# Guides\n',
    'docs/guides/alpha.md': '---\norder: 1\n---\n# Alpha\n',
    'docs/guides/beta.md': '---\norder: 2\n---\n# Beta\n',
    'docs/guides/gamma.md': '---\norder: 3\n---\n# Gamma\n',
    'docs/other/README.md': '# Other\n',
    'docs/other/xray.md': '---\norder: 1\n---\n# Xray\n',
    'docs/other/yankee.md': '---\norder: 2\n---\n# Yankee\n',
  };

  it('lands where it was dropped: the order keys of the target folder and of the moved page are written', async () => {
    // Regression: the move kept the page's old `order: 2` from the other folder, so it landed after "Beta".
    const h = await harness(files);
    expect(childNames(h, 'docs/guides')).toEqual(['alpha.md', 'beta.md', 'gamma.md']);
    // The tree's drop between the folder page row and "Alpha" (dropToRequest): a move with `before: 'alpha'`.
    const e = await h.plan({ kind: 'move', source: 'docs/other/yankee.md', targetFolder: 'docs/guides', before: 'alpha' });
    expect(opsOf(e)).toEqual([
      'move docs/other/yankee.md -> docs/guides/yankee.md',
      'edit docs/guides/yankee.md',
      'edit docs/guides/alpha.md',
      'edit docs/guides/beta.md',
      'edit docs/guides/gamma.md',
    ]);
    expect(await editedText(h, e, 'docs/guides/yankee.md', 'docs/other/yankee.md')).toBe('---\norder: 1\n---\n# Yankee\n');
    expect(await editedText(h, e, 'docs/guides/gamma.md')).toBe('---\norder: 4\n---\n# Gamma\n');
    await applyAndRefresh(h, e);
    expect(childNames(h, 'docs/guides')).toEqual(['yankee.md', 'alpha.md', 'beta.md', 'gamma.md']);
    expect(childNames(h, 'docs/other')).toEqual(['xray.md']);
  });

  it('dropped between two pages, or after the last one', async () => {
    const h = await harness(files);
    const between = await h.plan({ kind: 'move', source: 'docs/other/xray.md', targetFolder: 'docs/guides', before: 'gamma' });
    await applyAndRefresh(h, between);
    expect(childNames(h, 'docs/guides')).toEqual(['alpha.md', 'beta.md', 'xray.md', 'gamma.md']);
    // After the last page (`before: null`): only the moved page gets a new number, the others keep theirs.
    const last = await h.plan({ kind: 'move', source: 'docs/other/yankee.md', targetFolder: 'docs/guides', before: null });
    expect(opsOf(last)).toEqual(['move docs/other/yankee.md -> docs/guides/yankee.md', 'edit docs/guides/yankee.md']);
    await applyAndRefresh(h, last);
    expect(childNames(h, 'docs/guides')).toEqual(['alpha.md', 'beta.md', 'xray.md', 'gamma.md', 'yankee.md']);
  });

  it('dropped onto an ordered folder it goes last; onto a folder sorted by title it is sorted by its title there', async () => {
    const h = await harness({ ...files, 'docs/plain/one.md': '# One\n', 'docs/plain/two.md': '# Two\n' });
    const into = await h.plan({ kind: 'move', source: 'docs/other/xray.md', targetFolder: 'docs/guides' });
    expect(opsOf(into)).toEqual(['move docs/other/xray.md -> docs/guides/xray.md', 'edit docs/guides/xray.md']);
    expect(await editedText(h, into, 'docs/guides/xray.md', 'docs/other/xray.md')).toBe('---\norder: 4\n---\n# Xray\n');
    await applyAndRefresh(h, into);
    expect(childNames(h, 'docs/guides')).toEqual(['alpha.md', 'beta.md', 'gamma.md', 'xray.md']);
    // No page of docs/plain has an order key: the folder stays sorted by title, so the old key from guides goes.
    const plain = await h.plan({ kind: 'move', source: 'docs/guides/gamma.md', targetFolder: 'docs/plain' });
    expect(opsOf(plain)).toEqual(['move docs/guides/gamma.md -> docs/plain/gamma.md', 'edit docs/plain/gamma.md']);
    await applyAndRefresh(h, plain);
    expect(childNames(h, 'docs/plain')).toEqual(['gamma.md', 'one.md', 'two.md']);
    expect(await h.text('docs/plain/gamma.md')).not.toContain('order:');
  });

  it('a folder page dropped between two pages takes its place too', async () => {
    const h = await harness({ ...files, 'docs/other/zulu/README.md': '---\norder: 3\n---\n# Zulu\n', 'docs/other/zulu/child.md': '# Child\n' });
    const e = await h.plan({ kind: 'move', source: 'docs/other/zulu/README.md', targetFolder: 'docs/guides', before: 'beta' });
    expect(await editedText(h, e, 'docs/guides/zulu/README.md', 'docs/other/zulu/README.md')).toBe('---\norder: 2\n---\n# Zulu\n');
    await applyAndRefresh(h, e);
    expect(childNames(h, 'docs/guides')).toEqual(['alpha.md', 'zulu', 'beta.md', 'gamma.md']);
  });
});

describe('a folder without README.md in a folder ordered by front matter (FR-TREE-04, FR-TREE-05)', () => {
  const files = {
    '.gitedit/config.yml': FRONTMATTER_CONFIG,
    'docs/guides/README.md': '# Guides\n',
    'docs/guides/alpha.md': '---\norder: 1\n---\n# Alpha\n',
    'docs/guides/beta.md': '---\norder: 2\n---\n# Beta\n',
    'docs/guides/zeta/one.md': '# One\n',
  };

  it('a drop that would place it before a page is refused and changes no file', async () => {
    // Regression: the plan rewrote the order keys of alpha.md and beta.md (two changed files) and the tree stayed the same.
    const h = await harness(files);
    expect(childNames(h, 'docs/guides')).toEqual(['alpha.md', 'beta.md', 'zeta']);
    // dropToRequest for a drop of "zeta" above "Alpha" in the same folder.
    await expect(h.plan({ kind: 'reorder', folder: 'docs/guides', orderedNames: ['zeta', 'alpha', 'beta'] })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message:
        '"zeta" has no README.md, so its place cannot be kept in front matter: folders without one come after the pages. Add a README.md to "zeta" to order it.',
    });
    // "Beta" dropped below the folder: the pages keep their order, so nothing would change either.
    await expect(h.plan({ kind: 'reorder', folder: 'docs/guides', orderedNames: ['alpha', 'zeta', 'beta'] })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('"zeta" has no README.md'),
    });
    // The same order again.
    await expect(h.plan({ kind: 'reorder', folder: 'docs/guides', orderedNames: ['alpha', 'beta', 'zeta'] })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'guides/ is already in this order.',
    });
  });

  it('pages still reorder around it, and only the page that moved gets a new key', async () => {
    const h = await harness({ ...files, 'docs/guides/gamma.md': '---\norder: 3\n---\n# Gamma\n' });
    // "Alpha" dropped below the folder: the closest order front matter can keep.
    const e = await h.plan({ kind: 'reorder', folder: 'docs/guides', orderedNames: ['beta', 'zeta', 'gamma', 'alpha'] });
    expect(opsOf(e)).toEqual(['edit docs/guides/alpha.md']);
    expect(await editedText(h, e, 'docs/guides/alpha.md')).toBe('---\norder: 4\n---\n# Alpha\n');
    await applyAndRefresh(h, e);
    expect(childNames(h, 'docs/guides')).toEqual(['beta.md', 'gamma.md', 'alpha.md', 'zeta']);
  });
});

describe('order keys with gaps, such as weights 10, 20, 30 (FR-TREE-04, FR-TREE-05)', () => {
  const files = {
    '.gitedit/config.yml': `${FRONTMATTER_CONFIG}  orderKey: weight\n`,
    'docs/guides/README.md': '# Guides\n',
    'docs/guides/alpha.md': '---\nweight: 10\n---\n# Alpha\n',
    'docs/guides/beta.md': '---\nweight: 20\n---\n# Beta\n',
    'docs/guides/gamma.md': '---\nweight: 30\n---\n# Gamma\n',
    'docs/guides/notes.md': '# Notes\n',
    'docs/other/README.md': '# Other\n',
    'docs/other/yankee.md': '---\nweight: 10\n---\n# Yankee\n',
  };
  const unchanged = async (h: Harness, e: WorkspaceEdit) => {
    expect(opsOf(e).filter((o) => /alpha|beta|gamma|notes/.test(o))).toEqual([]);
    for (const [p, t] of Object.entries(files)) if (/guides\/(alpha|beta|gamma|notes)/.test(p)) expect(await h.text(p)).toBe(t);
  };

  it('a page dropped onto the folder goes last with the next weight, and the pages that stay keep theirs', async () => {
    // Regression: every page of the folder was numbered 1, 2, 3 again, three files the user did not touch.
    const h = await harness(files);
    expect(childNames(h, 'docs/guides')).toEqual(['alpha.md', 'beta.md', 'gamma.md', 'notes.md']);
    const e = await h.plan({ kind: 'move', source: 'docs/other/yankee.md', targetFolder: 'docs/guides' });
    expect(opsOf(e)).toEqual(['move docs/other/yankee.md -> docs/guides/yankee.md', 'edit docs/guides/yankee.md']);
    await applyAndRefresh(h, e);
    await unchanged(h, e);
    expect(await h.text('docs/guides/yankee.md')).toBe('---\nweight: 40\n---\n# Yankee\n');
    // A page without a key still shows after the ordered ones.
    expect(childNames(h, 'docs/guides')).toEqual(['alpha.md', 'beta.md', 'gamma.md', 'yankee.md', 'notes.md']);
  });

  it('a page dropped between two pages takes a weight between theirs', async () => {
    const h = await harness(files);
    const e = await h.plan({ kind: 'move', source: 'docs/other/yankee.md', targetFolder: 'docs/guides', before: 'gamma' });
    expect(opsOf(e)).toEqual(['move docs/other/yankee.md -> docs/guides/yankee.md', 'edit docs/guides/yankee.md']);
    await applyAndRefresh(h, e);
    await unchanged(h, e);
    expect(await h.text('docs/guides/yankee.md')).toBe('---\nweight: 25\n---\n# Yankee\n');
    expect(childNames(h, 'docs/guides')).toEqual(['alpha.md', 'beta.md', 'yankee.md', 'gamma.md', 'notes.md']);
    // Above the first page.
    const first = await h.plan({ kind: 'move', source: 'docs/guides/yankee.md', targetFolder: 'docs/other' });
    await applyAndRefresh(h, first);
    const top = await h.plan({ kind: 'move', source: 'docs/other/yankee.md', targetFolder: 'docs/guides', before: 'alpha' });
    expect(opsOf(top)).toEqual(['move docs/other/yankee.md -> docs/guides/yankee.md', 'edit docs/guides/yankee.md']);
    await applyAndRefresh(h, top);
    await unchanged(h, top);
    expect(await h.text('docs/guides/yankee.md')).toBe('---\nweight: 5\n---\n# Yankee\n');
    expect(childNames(h, 'docs/guides')).toEqual(['yankee.md', 'alpha.md', 'beta.md', 'gamma.md', 'notes.md']);
  });

  it('a reorder in the folder writes only the key of the page that moved', async () => {
    const h = await harness(files);
    // "Gamma" dragged above "Alpha", then "Alpha" below "Gamma"... each a single key.
    const up = await h.plan({ kind: 'reorder', folder: 'docs/guides', orderedNames: ['gamma', 'alpha', 'beta', 'notes'] });
    expect(opsOf(up)).toEqual(['edit docs/guides/gamma.md']);
    await applyAndRefresh(h, up);
    expect(await h.text('docs/guides/gamma.md')).toBe('---\nweight: 5\n---\n# Gamma\n');
    expect(childNames(h, 'docs/guides')).toEqual(['gamma.md', 'alpha.md', 'beta.md', 'notes.md']);
    const swap = await h.plan({ kind: 'reorder', folder: 'docs/guides', orderedNames: ['gamma', 'beta', 'alpha', 'notes'] });
    expect(opsOf(swap)).toHaveLength(1);
    await applyAndRefresh(h, swap);
    expect(childNames(h, 'docs/guides')).toEqual(['gamma.md', 'beta.md', 'alpha.md', 'notes.md']);
    // A page without a key dropped between two ordered ones gets one; the folder's pages keep theirs.
    const notes = await h.plan({ kind: 'reorder', folder: 'docs/guides', orderedNames: ['gamma', 'notes', 'beta', 'alpha'] });
    expect(opsOf(notes)).toEqual(['edit docs/guides/notes.md']);
    await applyAndRefresh(h, notes);
    expect(childNames(h, 'docs/guides')).toEqual(['gamma.md', 'notes.md', 'beta.md', 'alpha.md']);
  });

  it('property: a reorder or a move shows the pages in the order asked for, whatever keys they had', async () => {
    const key = fc.oneof(
      fc.constant(null),
      fc.integer({ min: 0, max: 40 }),
      fc.integer({ min: 1, max: 6 }).map((n) => n * 10),
    );
    const folder = (keys: readonly (number | null)[]) => ({
      '.gitedit/config.yml': `${FRONTMATTER_CONFIG}  orderKey: weight\n`,
      'docs/f/README.md': '# F\n',
      ...Object.fromEntries(keys.map((k, i) => [`docs/f/p${i}.md`, k === null ? `# P${i}\n` : `---\nweight: ${k}\n---\n# P${i}\n`])),
      'docs/o/README.md': '# O\n',
      'docs/o/moved.md': '---\nweight: 3\n---\n# Moved\n',
    });
    await fc.assert(
      fc.asyncProperty(fc.array(key, { minLength: 1, maxLength: 6 }), fc.infiniteStream(fc.nat()), async (keys, picks) => {
        const h = await harness(folder(keys));
        const shown = childNames(h, 'docs/f');
        const wanted = [...shown];
        for (let i = wanted.length - 1; i > 0; i--) {
          const j = picks.next().value % (i + 1);
          [wanted[i], wanted[j]] = [wanted[j]!, wanted[i]!];
        }
        if (wanted.join() !== shown.join())
          await applyAndRefresh(h, await h.plan({ kind: 'reorder', folder: 'docs/f', orderedNames: wanted.map((n) => n.replace(/\.md$/, '')) }));
        const now = childNames(h, 'docs/f');
        expect(now).toEqual(wanted);
        const at = picks.next().value % (now.length + 1);
        const before = at < now.length ? now[at]!.replace(/\.md$/, '') : null;
        await applyAndRefresh(h, await h.plan({ kind: 'move', source: 'docs/o/moved.md', targetFolder: 'docs/f', before }));
        expect(childNames(h, 'docs/f')).toEqual([...now.slice(0, at), 'moved.md', ...now.slice(at)]);
      }),
      { numRuns: 60 },
    );
    // 60 workspaces planned, applied and refreshed: about a second alone, but over Vitest's 5 s default on a busy
    // Windows machine running the whole suite.
  }, 60_000);

  it('numbers the pages again only when no key fits between the neighbours', async () => {
    const h = await harness({ ...files, 'docs/guides/beta.md': '---\nweight: 11\n---\n# Beta\n' });
    const e = await h.plan({ kind: 'move', source: 'docs/other/yankee.md', targetFolder: 'docs/guides', before: 'beta' });
    await applyAndRefresh(h, e);
    expect(childNames(h, 'docs/guides')).toEqual(['alpha.md', 'yankee.md', 'beta.md', 'gamma.md', 'notes.md']);
    expect(await h.text('docs/guides/yankee.md')).toBe('---\nweight: 2\n---\n# Yankee\n');
  });
});
