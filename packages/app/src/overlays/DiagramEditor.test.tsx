import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalDiagramXml, crc32, extractDiagramXml } from '@gitedit/drawio';
import { GitEditError } from '@gitedit/platform';
import { ServicesProvider } from '../services/context';
import { createMockServices } from '../services/mock/index';
import { SAMPLE_DIAGRAM_SVG } from '../services/mock/diagrams';
import { parseLocation } from '../router';
import { DiagramEditorOverlay } from './DiagramEditor';
import { closeDiagramEditor, createDiagramInEditor, openDiagramEditor, useDiagramStore } from './diagramStore';
import { ROOT, createHarness } from '../../test/real/harness';
import { assetToken } from '../services/assetVersions';

vi.setConfig({ testTimeout: 20_000 });

const PAGE = 'docs/architecture/README.md';
const OVERVIEW = 'docs/architecture/diagrams/overview.drawio.svg';
const loc = () => parseLocation(location.hash);

afterEach(() => {
  cleanup();
  useDiagramStore.setState({ request: null });
  history.replaceState(null, '', '#/welcome');
});

describe('diagram store (FR-DIO-03/05)', () => {
  it('opens the overlay with the path in the URL', () => {
    history.replaceState(null, '', `#/page?path=${encodeURIComponent(PAGE)}&mode=edit`);
    openDiagramEditor(OVERVIEW);
    expect(loc().overlay).toBe('diagram');
    expect(loc().overlayParams).toEqual({ path: OVERVIEW });
    expect(loc().route).toMatchObject({ screen: 'page', path: PAGE, mode: 'edit' });
    closeDiagramEditor();
    expect(loc().overlay).toBeNull();
  });

  it('a new diagram that is closed before its first write resolves null (the page stays untouched)', async () => {
    history.replaceState(null, '', `#/page?path=${encodeURIComponent(PAGE)}&mode=edit`);
    const pending = createDiagramInEditor(PAGE, 'drawio.svg');
    expect(loc().overlayParams).toEqual({ page: PAGE, new: '1' });
    expect(useDiagramStore.getState().request).toMatchObject({ kind: 'new', page: PAGE, format: 'drawio.svg' });
    closeDiagramEditor();
    await expect(pending).resolves.toBeNull();
  });
});

describe('mock DiagramService', () => {
  it('opens the seed diagram, writes through the normalizer and versions the image URL', async () => {
    const s = createMockServices({ startWithRepository: true, latencyMs: 0, drawioBase: '/__drawio/31.5.3/' });
    const file = await s.diagrams.open(OVERVIEW);
    expect(file.format).toBe('drawio.svg');
    expect(file.xml).toContain('value="Web app"');
    const before = s.pages.assetUrl(OVERVIEW);
    expect(before.startsWith('data:image/svg+xml;base64,')).toBe(true);

    // Same diagram: nothing written, no new version.
    expect(await s.diagrams.save({ path: OVERVIEW, xml: file.xml, image: SAMPLE_DIAGRAM_SVG, expectOid: file.oid })).toEqual({
      oid: file.oid,
      unchanged: true,
    });
    expect(s.pages.assetVersions.get().files.size).toBe(0);

    const edited = file.xml.replace('value="API"', 'value="Gateway"');
    const r = await s.diagrams.save({ path: OVERVIEW, xml: edited, image: SAMPLE_DIAGRAM_SVG, expectOid: file.oid });
    expect(r.unchanged).toBe(false);
    expect(assetToken(s.pages.assetVersions.get(), OVERVIEW)).toBe(r.oid.slice(0, 12));
    const after = s.pages.assetUrl(OVERVIEW);
    expect(after).not.toBe(before);
    const saved = Uint8Array.from(atob(after.slice('data:image/svg+xml;base64,'.length)), (c) => c.charCodeAt(0));
    expect(await canonicalDiagramXml((await extractDiagramXml(saved, 'drawio.svg'))!)).toBe(await canonicalDiagramXml(edited));

    // The disk moved on: a write against the old oid conflicts.
    await expect(s.diagrams.save({ path: OVERVIEW, xml: file.xml, image: SAMPLE_DIAGRAM_SVG, expectOid: file.oid })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('creates a new diagram as a page asset and returns the Markdown to insert', async () => {
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const xml = (await s.diagrams.open(OVERVIEW)).xml;
    const created = await s.diagrams.create({ page: PAGE, format: 'drawio.svg', xml, image: SAMPLE_DIAGRAM_SVG });
    expect(created.path).toBe('docs/architecture/README.assets/diagram.drawio.svg');
    expect(created.markdown).toBe('![](README.assets/diagram.drawio.svg)');
    expect((await s.diagrams.open(created.path)).xml).toContain('<mxfile host="GitEdit">');
  });

  it('new diagrams default to .drawio.png (FR-DIO-03) and are stored as PNG with the XML embedded', async () => {
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    expect(s.diagrams.defaultFormat()).toBe('drawio.png');
    const xml = (await s.diagrams.open(OVERVIEW)).xml;
    const created = await s.diagrams.create({ page: PAGE, format: s.diagrams.defaultFormat(), xml, image: TINY_PNG, imagePage: 0 });
    expect(created.path).toBe('docs/architecture/README.assets/diagram.drawio.png');
    expect(created.markdown).toBe('![](README.assets/diagram.drawio.png)');
    const reopened = await s.diagrams.open(created.path);
    expect(reopened.format).toBe('drawio.png');
    expect(await canonicalDiagramXml(reopened.xml)).toBe(await canonicalDiagramXml(xml));
  });

  it('the image page follows the user setting: the first page by default, or the page open when writing (FR-DIO-07)', async () => {
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    expect(s.settings.value.get().diagramImagePage).toBe('first');
    expect(s.diagrams.exportPage()).toBe(0);
    await s.settings.update({ diagramImagePage: 'current' });
    expect(s.diagrams.exportPage()).toBe('current');
  });

  it('flushWrites runs the writer the open editor registered, and nothing once it unregistered (D-36)', async () => {
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const calls: string[] = [];
    const off = s.diagrams.registerWriter(async () => void calls.push('write'));
    await s.diagrams.flushWrites();
    expect(calls).toEqual(['write']);
    off();
    await s.diagrams.flushWrites();
    expect(calls).toEqual(['write']);
    // A writer that could not write: flushing rejects with its reason (the close guard tells the user), after every
    // writer ran.
    const off2 = s.diagrams.registerWriter(() => Promise.reject(new GitEditError('LOCKED', 'Another program has the file open.')));
    const off3 = s.diagrams.registerWriter(async () => void calls.push('other'));
    await expect(s.diagrams.flushWrites()).rejects.toMatchObject({ code: 'LOCKED' });
    expect(calls).toEqual(['write', 'other']);
    off2();
    off3();
    await s.diagrams.flushWrites();
  });

  it('has no way to keep drafts any more: no draft handles, no draft flush (D-36)', () => {
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    expect('openDraft' in s.diagrams).toBe(false);
    expect('flushDrafts' in s.diagrams).toBe(false);
  });
});

describe('real DiagramService', () => {
  it('closing the repository runs the open editor’s writer once, and reports its failure once (D-36)', async () => {
    // Regression: the service registered its writers for closing the repository as well, next to the context's flush
    // that runs them already: a diagram that could not be written was tried twice as often, and reported twice.
    const h = await createHarness({ '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n', 'docs/README.md': '# Docs\n' });
    try {
      await h.services.repositories.open(ROOT);
      const failure = new GitEditError('LOCKED', 'Another program has the file open.');
      let calls = 0;
      const off = h.services.diagrams.registerWriter(async () => {
        calls++;
        throw failure;
      });
      await h.services.repositories.close();
      expect(calls).toBe(1);
      expect(h.errors.filter((e) => e === failure)).toHaveLength(1);
      off();
    } finally {
      await h.dispose();
    }
  });
});

/** A structurally valid 2×2 PNG (the normalizer reads chunks, never pixels; real exports are tested in @gitedit/drawio). */
const TINY_PNG = ((): Uint8Array => {
  const chunk = (type: string, data: number[]) => {
    const body = Uint8Array.from([...type].map((c) => c.charCodeAt(0)).concat(data));
    const crc = crc32(body);
    const len = data.length;
    return [len >>> 24, (len >>> 16) & 255, (len >>> 8) & 255, len & 255, ...body, crc >>> 24, (crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255];
  };
  return Uint8Array.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk('IHDR', [0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0]),
    ...chunk('IDAT', [0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]),
    ...chunk('IEND', []),
  ]);
})();

describe('Diagram editor overlay', () => {
  it('without a bundled editor it says so, has no Save, and Close closes it', async () => {
    const s = createMockServices({ startWithRepository: true, latencyMs: 0 });
    history.replaceState(null, '', `#/page?path=${encodeURIComponent(PAGE)}&mode=edit&overlay=diagram&o.path=${encodeURIComponent(OVERVIEW)}`);
    render(
      <ServicesProvider services={s}>
        <DiagramEditorOverlay />
      </ServicesProvider>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Diagram editor: overview.drawio.svg' });
    expect(dialog.textContent).toContain('The diagram editor is not available here.');
    expect(dialog.textContent).toContain(OVERVIEW);
    expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(loc().overlay).toBeNull());
  });
});
