// @vitest-environment node
/// <reference types="node" />
/**
 * Changes after the diagram editor's writes (D-36, FR-GIT-01, FR-DIO-02): the editor writes a diagram 1 s after each
 * change through `DiagramService.save`. The workspace worker suppresses the write's own watcher echo and, for a file
 * the tree already lists, sends no tree patch, so the git state only learns about the write from the service. Real git
 * on the design fixture (`tools/fixture-repo --state clean`), through the desktop host core; the mock diagram service
 * reports such a write to its `written` hook, for the mock services' Changes (parity).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gitBlobOid } from '@gitedit/text';
import { SAMPLE_XML, createMockDiagrams } from '../../src/services/mock/diagrams';
import type { ChangeEntry, ChangesView, WorkspaceService } from '../../src/services/types';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';

let h: GitHarness;
beforeAll(async () => {
  h = await createGitHarness('clean');
}, 120_000);
afterAll(async () => {
  await h?.dispose();
}, 60_000);

const T = 60_000;
/** The fixture's committed `.drawio.svg` (clean in `--state clean`). */
const DIAGRAM = 'docs/architecture/diagrams/overview.drawio.svg';

const changes = (pred: (c: ChangesView) => boolean, timeoutMs?: number) =>
  until(() => {
    const c = h.services.git.changes.get();
    if (!c || !pred(c)) throw new Error(`changes not as expected: ${JSON.stringify(c?.groups.unstaged)}`);
    return c;
  }, timeoutMs);
const row = (c: ChangesView | null): ChangeEntry | undefined => c?.groups.unstaged.find((e) => e.path === DIAGRAM);
/** What `git diff --numstat` says about the diagram now (the counts Changes should show). */
const numstat = (): { readonly added: number; readonly removed: number } => {
  const [added, removed] = git(h.repo, ['diff', '--numstat', '--', DIAGRAM]).trim().split('\t');
  return { added: Number(added), removed: Number(removed) };
};
/** Whether the diagram's Changes row shows `counts`. */
const shows = (c: ChangesView, counts: { readonly added: number; readonly removed: number }) => {
  const r = row(c);
  return r !== undefined && (r.added ?? 0) === counts.added && (r.removed ?? 0) === counts.removed;
};
/** The diagram with one more box (`label`): every write changes the XML, so the normalizer writes it. */
const withBox = (xml: string, label: string) =>
  xml.replace(
    '</root>',
    `<mxCell id="box-${label}" value="${label}" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="0" y="400" width="80" height="40" as="geometry"/></mxCell></root>`,
  );
/** The image the editor exports with the XML: `lines` lines in its body, so each write moves the line counts. */
const image = (lines: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="10px" height="10px" viewBox="0 0 10 10">\n${'<g/>\n'.repeat(lines)}</svg>\n`;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The diagram open in the editor (`track`, like `DiagramEditor`): each write goes out with the oid the last one left. */
async function openDiagram() {
  const file = await h.services.diagrams.open(DIAGRAM);
  let oid = file.oid;
  let xml = file.xml;
  const tracking = h.services.diagrams.track(DIAGRAM, oid, () => {});
  return {
    async write(label: string, lines: number) {
      xml = withBox(xml, label);
      const r = await h.services.diagrams.save({ path: DIAGRAM, xml, image: image(lines), expectOid: oid });
      expect(r.unchanged).toBe(false);
      oid = r.oid;
      tracking.update(oid);
    },
    close: () => tracking.dispose(),
  };
}

describe('Changes after the diagram editor writes (D-36)', () => {
  it(
    'a diagram the editor writes joins Changes with its line counts, and its next write updates them, with nothing else reading the status',
    async () => {
      // Regression: a write of a diagram the tree already lists sent no tree patch and no workspace event (its watcher
      // echo is dropped), so the status was not read again: the diagram joined Changes, or got its new counts, only
      // when something else (another file, a git operation) made the status read.
      const core = h.git.core;
      await changes((c) => c.summary.changeCount === 0);
      await core.settled();
      const editor = await openDiagram();
      try {
        await editor.write('Cache', 3);
        const first = numstat();
        expect(first.added).toBeGreaterThan(0);
        const c = await changes((x) => row(x) !== undefined, 10_000);
        expect(row(c)).toMatchObject({ path: DIAGRAM, status: 'M', isAsset: true });
        expect(shows(c, first)).toBe(true);
        // Written again while it shows as changed: the counts follow once the writes pause.
        await editor.write('Queue', 9);
        const second = numstat();
        expect(second).not.toEqual(first);
        await changes((x) => shows(x, second), 15_000);
        expect(readFileSync(join(h.repo, DIAGRAM), 'utf8')).toContain('box-Queue');
      } finally {
        editor.close();
      }
    },
    T,
  );

  it(
    'a burst of writes to a diagram that shows as changed reads the status once after it, with the last counts',
    async () => {
      const core = h.git.core;
      const editor = await openDiagram();
      try {
        // The diagram shows as changed, with its counts.
        await editor.write('Before', 10);
        const start = numstat();
        await changes((x) => shows(x, start), 15_000);
        await core.settled();
        const before = core.stats();
        // Ten writes, further apart than the status debounce (the editor writes 1 s after each change).
        for (let i = 0; i < 10; i++) {
          await editor.write(`Burst${i}`, 12 + i);
          await pause(200);
        }
        // Not one whole-repository status read per write (a stray watcher event may add one).
        expect(core.stats().statusReads - before.statusReads).toBeLessThanOrEqual(1);
        const last = numstat();
        // Once the writes pause, a read shows the last write's counts.
        await changes((x) => shows(x, last), 15_000);
        await core.settled();
        expect(core.stats().statusReads - before.statusReads).toBeLessThanOrEqual(2);
      } finally {
        editor.close();
      }
    },
    T,
  );

  it(
    'a new diagram created in a folder joins Changes (its edit reads the status)',
    async () => {
      const path = 'docs/architecture/diagrams/sketch.drawio';
      const xml = (await h.services.diagrams.open(DIAGRAM)).xml;
      const r = await h.services.diagrams.createAt({ path, xml });
      expect(r.path).toBe(path);
      const c = await changes((x) => x.groups.unstaged.some((e) => e.path === path), 10_000);
      expect(c.groups.unstaged.find((e) => e.path === path)).toMatchObject({ status: 'A', isAsset: true });
    },
    T,
  );
});

describe('the mock diagram service (parity)', () => {
  it('reports a save that changed a diagram to `written`, not one that changed nothing', async () => {
    const written: [string, boolean][] = [];
    const mock = createMockDiagrams({
      editorBase: null,
      isAsset: () => true,
      workspace: () => ({}) as WorkspaceService,
      call: (_method, fn) => Promise.resolve(fn()),
      written: (path, existed) => void written.push([path, existed]),
    });
    const path = 'docs/guides/flow.drawio';
    const oid = await gitBlobOid(new TextEncoder().encode(SAMPLE_XML));
    const xml = withBox(SAMPLE_XML, 'Cache');
    const r = await mock.service.save({ path, xml, expectOid: oid });
    expect(written).toEqual([[path, true]]);
    expect(await mock.service.save({ path, xml, expectOid: r.oid })).toEqual({ oid: r.oid, unchanged: true });
    expect(written).toEqual([[path, true]]);
  });
});
