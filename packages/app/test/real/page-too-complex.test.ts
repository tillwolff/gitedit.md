/**
 * Pages the Markdown parser must not be given (R3-15, #186), in the real services over the in-memory host: the page
 * view shows such a page as its text without asking the markdown worker, the edit session says so when it opens and
 * before it hands a change from disk to the editor (a pull that brings such a page while it is open in the visual
 * editor), and the markdown worker is never asked to parse such a text (diffs, renders). The services' parse guard runs
 * in this thread here (`localPageParser`: the nesting limit, no time limit); the time limit is `parse-guard.test.ts`'s.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { markdownRefusalOf } from '@gitedit/markdown';
import { markdownTitle } from '../../src/services/real/gitHost';
import { localPageParser } from '../../src/workers/parseGuard';
import { ROOT, createHarness, eventually, type Harness } from './harness';

const CONFIG = 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n';
const PAGE = '# Guide\n\nPlain text.\n';
const NESTED = `# Guide\n\n${'>'.repeat(200)} Deep.\n`;
const FILES = { '.gitedit/config.yml': CONFIG, 'docs/guide.md': PAGE, 'docs/nested.md': NESTED };

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});

async function open(): Promise<Harness> {
  current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
  await current.services.repositories.open(ROOT);
  return current;
}

describe('pages too complex for the Markdown parser (R3-15, #186)', () => {
  it('shows such a page as its text, and never asks the markdown worker to parse it', async () => {
    const h = await open();
    const view = await h.services.pages.view('docs/nested.md');
    expect(view.tooComplex).toBe('Its Markdown is nested more than 128 levels deep.');
    expect(view.rendered.blocks.map((b) => b.html)).toEqual([`<pre class="ge-plain-source"><code>${NESTED.replaceAll('>', '&gt;')}</code></pre>`]);
    // A render of such a text (the split preview) is refused before it reaches the worker, which would parse it.
    const err = await h.services.pages.render({ path: 'docs/nested.md', text: NESTED }).catch((e: unknown) => e);
    expect(markdownRefusalOf(err)?.kind).toBe('depth');
    const fine = await h.services.pages.view('docs/guide.md');
    expect(fine.tooComplex).toBeNull();
    expect(fine.rendered.blocks.some((b) => b.html.includes('Plain text.'))).toBe(true);
  });

  it('opens a session of such a page as too complex', async () => {
    const h = await open();
    const s = await h.services.pages.openEditor('docs/nested.md');
    expect(s.state.get().tooComplex).toBe('Its Markdown is nested more than 128 levels deep.');
    await s.close();
  });

  it('says so before it hands the editor a change from disk that makes the page too complex, and again when it is simple', async () => {
    const h = await open();
    const s = await h.services.pages.openEditor('docs/guide.md');
    expect(s.state.get().tooComplex ?? null).toBeNull();
    const seen: (string | null | undefined)[] = [];
    s.incoming.subscribe(() => void seen.push(s.state.get().tooComplex ?? null));
    await h.host.writeExternal('docs/guide.md', NESTED);
    await eventually(() => expect(seen).toEqual(['Its Markdown is nested more than 128 levels deep.']));
    await h.host.writeExternal('docs/guide.md', PAGE);
    await eventually(() => expect(seen).toEqual(['Its Markdown is nested more than 128 levels deep.', null]));
    // Checked again on request (the page was changed in Source).
    s.update({ edits: [{ from: 0, to: 0, insert: `${'>'.repeat(200)} x\n` }], text: `${'>'.repeat(200)} x\n${PAGE}` });
    await s.checkMarkdown!();
    expect(s.state.get().tooComplex).toBe('Its Markdown is nested more than 128 levels deep.');
    await s.close();
  });

  it('names a page that is not in the tree by its file name when it is too complex (deleted pages, other revisions)', async () => {
    const pages = localPageParser();
    expect(await markdownTitle(NESTED, 'docs/nested.md', pages)).toBe('nested');
    expect(await markdownTitle('---\ntitle: Runbook\n---\n# Deploy\n', 'docs/a.md', pages)).toBe('Runbook');
    expect(await markdownTitle(PAGE, 'docs/guide.md', pages)).toBe('Guide');
    expect(await markdownTitle('Text.\n', 'docs/plain.md', pages)).toBe('plain');
  });
});
