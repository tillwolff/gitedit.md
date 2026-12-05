/**
 * Writes before the window closes, the app quits, an update installs, the repository closes and git operations run
 * (NFR-05, D-36), and which git operations are GitEdit's own (no "changed outside GitEdit.md" marks), against the real
 * services over the in-memory host. Regressions of the D-36 review:
 * - a new slash-menu diagram's first write inserts its image into its page during the flush; the page is written too;
 * - a page whose write fails is still pending after the flush, and the flush says when the diagram editor could not
 *   write: the contract of the desktop renderer's answer to `before-close` (`writeBeforeClose` in
 *   `apps/desktop/src/renderer/before-close.ts`, tested in `apps/desktop/test/before-close.test.ts`), which then answers
 *   `setDocumentEdited(true)`;
 * - push and fetch change no file: an outside change while they run is marked.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { GitEditError, runTask } from '@gitedit/platform';
import type { PageEditSession } from '../../src/services/types';
import { withHostProgress } from '../../src/services/real/gitHost';
import { ROOT, createHarness, eventually, type Harness } from './harness';

const CONFIG = 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n';
const HOME = '# Acme docs\n\nStart with [the API](reference/api.md).\n';
const API = '# API reference\n\n## Endpoints\n\nSee [home](../README.md).\n';
const FILES = { '.gitedit/config.yml': CONFIG, 'docs/README.md': HOME, 'docs/reference/api.md': API };
const XML = `<mxfile host="test">
  <diagram id="p1" name="Page-1">
    <mxGraphModel>
      <root>
        <mxCell id="0" />
        <mxCell id="1" parent="0" />
        <mxCell id="b" value="New" vertex="1" parent="1"><mxGeometry width="80" height="40" as="geometry" /></mxCell>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>
`;

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});

/** The repository open; only flushes and closing write pages (no write timer fires during a test). */
async function open(): Promise<Harness> {
  current = await createHarness(FILES, { deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
  await current.services.repositories.open(ROOT);
  return current;
}

/**
 * The slash menu's "draw.io diagram" in the page `s` (FR-DIO-03/04, D-36), as the app wires it: the diagram editor's
 * writer creates the diagram on its first write and settles the page editor's request with the Markdown, which the page
 * editor then inserts at its caret (`createDiagramInEditor`, the editor's `#insertAsync`).
 */
function newDiagramIn(h: Harness, s: PageEditSession): { readonly markdown: Promise<string>; readonly off: () => void } {
  let settle!: (markdown: string) => void;
  const markdown = new Promise<string>((r) => (settle = r));
  void markdown.then((md) => {
    const text = h.pages.sessions.get(s.path)?.text ?? s.initial.text;
    s.update({ edits: [{ from: 0, to: 0, insert: md }], text: md + text });
  });
  let created = false;
  const off = h.services.diagrams.registerWriter(async () => {
    if (created) return;
    created = true;
    settle((await h.services.diagrams.create({ page: s.path, format: 'drawio', xml: XML, name: 'sketch' })).markdown);
  });
  return { markdown, off };
}

describe('writes before closing (NFR-05, D-36)', () => {
  it("the flush before a window closes, the app quits or a git operation runs also writes the image a new diagram's first write inserted", async () => {
    const h = await open();
    const s = await h.services.pages.openEditor('docs/README.md');
    const { markdown, off } = newDiagramIn(h, s);
    expect(await h.ctx.flushWrites()).toBe(true);
    const md = await markdown;
    expect(md).toContain('sketch.drawio)');
    expect(h.host.fs.readText('docs/README.md')).toBe(`${md}${HOME}`);
    off();
    expect(h.errors).toEqual([]);
  });

  it("closing the repository writes the image a new diagram's first write inserted before the page sessions close", async () => {
    const h = await open();
    const s = await h.services.pages.openEditor('docs/README.md');
    const { markdown, off } = newDiagramIn(h, s);
    await h.services.repositories.close();
    expect(h.host.fs.readText('docs/README.md')).toBe(`${await markdown}${HOME}`);
    off();
  });

  it('a page whose write fails is still pending after the flush, so the window asks before it closes', async () => {
    const h = await open();
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    const unwritten = () => [...h.pages.sessions.values()].some((x) => x.pending);
    const write = h.host.api.fsWriteFile;
    h.host.api.fsWriteFile = async () => {
      throw new GitEditError('LOCKED', 'Another program has the file open.');
    };
    s.update({ edits: [{ from: 0, to: 0, insert: 'Locked. ' }], text: `Locked. ${API}` });
    await h.ctx.flushWrites();
    expect(s.state.get().error).toMatchObject({ code: 'LOCKED' });
    expect(unwritten()).toBe(true);
    h.host.api.fsWriteFile = write;
    await h.ctx.flushWrites();
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(`Locked. ${API}`);
    expect(unwritten()).toBe(false);
  });

  it('the flush says when the diagram editor could not write; the pages are written all the same', async () => {
    const h = await open();
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    s.update({ edits: [{ from: 0, to: 0, insert: 'Typed. ' }], text: `Typed. ${API}` });
    const failure = new GitEditError('PERMISSION_DENIED', 'The diagram file is read-only.');
    const off = h.services.diagrams.registerWriter(async () => {
      throw failure;
    });
    expect(await h.ctx.flushWrites()).toBe(false);
    expect(h.host.fs.readText('docs/reference/api.md')).toBe(`Typed. ${API}`);
    expect(h.errors).toContain(failure);
    off();
    expect(await h.ctx.flushWrites()).toBe(true);
  });
});

describe('own git operations (D-36)', () => {
  /** Runs a host task named `prefix` during which another program changes the open page. */
  async function changedOutsideDuring(h: Harness, s: PageEditSession, prefix: string, text: string): Promise<void> {
    await runTask(prefix, (t) =>
      withHostProgress(h.ctx, t, prefix, async () => {
        const reloaded = new Promise<void>((resolve) => {
          const off = s.incoming.subscribe((e) => {
            if (e.reason !== 'external-reload') return;
            off();
            resolve();
          });
        });
        await h.host.writeExternal(s.path, text);
        await reloaded;
      }),
    ).result;
  }

  it('push and fetch change no file: a change made outside GitEdit.md while they run is marked', async () => {
    const h = await open();
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    await changedOutsideDuring(h, s, 'push', `${API}\nPushed meanwhile.\n`);
    expect(s.changeMarks!.get()).toEqual([expect.objectContaining({ kind: 'external', by: 'outside GitEdit.md' })]);
    await changedOutsideDuring(h, s, 'fetch', `Fetched meanwhile.\n\n${API}\nPushed meanwhile.\n`);
    expect(s.changeMarks!.get().map((m) => m.kind)).toEqual(['external', 'external']);
  });

  it('a pull can change files: what changes while it runs is its own (no marks)', async () => {
    const h = await open();
    const s = await h.services.pages.openEditor('docs/reference/api.md');
    await changedOutsideDuring(h, s, 'pull', `${API}\nPulled.\n`);
    await eventually(() => expect(h.services.pages.markdown(s.path)).resolves.toBe(`${API}\nPulled.\n`));
    expect(s.changeMarks!.get()).toEqual([]);
  });
});
