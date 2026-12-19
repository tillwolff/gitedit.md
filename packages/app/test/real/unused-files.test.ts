/**
 * "Find unused files" (FR-ASSET-09) over the real services, the workspace worker and the in-memory host: which files
 * count as used (Markdown images and links, HTML `<img>`, reference definitions), the folder scope, a link typed moments
 * ago in an open page (written and indexed first, D-36), and the bulk delete through the workspace with Undo.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { PageEditSession } from '../../src/services/types';
import { ROOT, bytes, createHarness, type Harness } from './harness';

const CONFIG = 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n';
const DEPLOY = [
  '# Deploy',
  '',
  '![Pipeline](deploy.assets/pipeline.png)',
  '',
  '<img src="diagram.svg" alt="Diagram">',
  '',
  'Read the [handbook][hb].',
  '',
  '[hb]: handbook.pdf',
  '',
].join('\n');
const FILES: Record<string, string | Uint8Array> = {
  '.gitedit/config.yml': CONFIG,
  'docs/README.md': '# Docs\n\nStart with [Deploy](guides/deploy.md).\n',
  'docs/guides/deploy.md': DEPLOY,
  'docs/guides/deploy.assets/pipeline.png': bytes('png used'),
  'docs/guides/deploy.assets/old.png': bytes('png not used'),
  'docs/guides/diagram.svg': bytes('<svg/>'),
  'docs/guides/handbook.pdf': bytes('%PDF used'),
  'docs/logo.png': bytes('logo, no page shows it'),
  // Outside the docs root: never listed.
  'assets/outside.png': bytes('outside'),
};

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});

async function open(o: Parameters<typeof createHarness>[1] = {}) {
  current = await createHarness(FILES, o);
  await current.services.repositories.open(ROOT);
  await current.workspace.remote.idle();
  return current;
}

/** Types into an editor session as the editor would (one TextEdit on the session's current text). */
function type(h: Harness, s: PageEditSession, at: number, insert: string): void {
  const before = h.pages.sessions.get(s.path)!.text;
  s.update({ edits: [{ from: at, to: at, insert }], text: before.slice(0, at) + insert + before.slice(at) });
}

describe('Find unused files (FR-ASSET-09)', () => {
  it('lists the files of the docs root no page links to or shows, with folders relative to the docs root and sizes', async () => {
    const h = await open();
    const v = await h.services.workspace.unusedFiles();
    expect(v.complete).toBe(true);
    expect(v.folder).toBe('docs');
    expect(v.displayFolder).toBe('docs/');
    expect(v.files).toEqual([
      { path: 'docs/guides/deploy.assets/old.png', name: 'old.png', folder: 'guides/deploy.assets/', sizeBytes: bytes('png not used').length },
      { path: 'docs/logo.png', name: 'logo.png', folder: '', sizeBytes: bytes('logo, no page shows it').length },
    ]);
    expect(v.totalBytes).toBe(bytes('png not used').length + bytes('logo, no page shows it').length);
  });

  it('a folder lists only what is below it', async () => {
    const h = await open();
    const v = await h.services.workspace.unusedFiles('docs/guides');
    expect(v.displayFolder).toBe('guides/');
    expect(v.files.map((f) => f.path)).toEqual(['docs/guides/deploy.assets/old.png']);
  });

  it('a link typed moments ago in an open page counts (written and indexed first, D-36)', async () => {
    const h = await open({ deps: { writeDelayMs: 60_000, writeMaxWaitMs: 60_000 } });
    const s = await h.services.pages.openEditor('docs/README.md');
    type(h, s, 0, '![Logo](logo.png)\n\n');
    const v = await h.services.workspace.unusedFiles();
    expect(v.files.map((f) => f.path)).toEqual(['docs/guides/deploy.assets/old.png']);
    expect(h.host.fs.readText('docs/README.md')).toContain('![Logo](logo.png)');
  });

  it('deletes the files in one change that Undo brings back', async () => {
    const h = await open();
    const v = await h.services.workspace.unusedFiles();
    const plan = await h.services.workspace.plan({ kind: 'delete', targets: v.files.map((f) => f.path) });
    expect(plan.label).toBe('Delete 2 files');
    expect(plan.warnings).toEqual([]);
    expect(plan.files.map((f) => `${f.change} ${f.path}`).sort()).toEqual(['delete docs/guides/deploy.assets/old.png', 'delete docs/logo.png']);
    const applied = await h.services.workspace.apply(plan.id);
    expect(applied.message).toBe('Deleted 2 files');
    expect(await h.host.fs.stat('docs/logo.png')).toBeNull();
    expect(await h.host.fs.stat('docs/guides/deploy.assets/old.png')).toBeNull();
    expect(await h.host.fs.stat('docs/guides/deploy.assets/pipeline.png')).not.toBeNull();
    expect((await h.services.workspace.unusedFiles()).files).toEqual([]);
    await h.services.workspace.undo(applied.id);
    expect(await h.host.fs.stat('docs/logo.png')).not.toBeNull();
    expect((await h.services.workspace.unusedFiles()).files.map((f) => f.path)).toEqual(['docs/guides/deploy.assets/old.png', 'docs/logo.png']);
  });
});
