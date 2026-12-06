/// <reference types="node" />
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sampleDocx, samplePdf, sampleXlsx } from '@gitedit/preview/testing';
import { createGitHarness, git, type GitHarness } from './gitHarness';

/**
 * The FileService and the file diffs over real git and the desktop host core (FR-ASSET-12..14, D-40): the working tree
 * through the host's file system, revisions as git blobs, the converting in the markdown worker core.
 */
const T = 60_000;
const DIR = 'docs/reports';
const XLSX = `${DIR}/budget.xlsx`;
const DOCX = `${DIR}/summary.docx`;
const PDF = `${DIR}/report.pdf`;
const CSV = `${DIR}/costs.csv`;

let h: GitHarness;

beforeAll(async () => {
  h = await createGitHarness('clean');
  const put = (path: string, bytes: Uint8Array | string) => writeFile(join(h.repo, path), bytes);
  await mkdir(join(h.repo, DIR), { recursive: true });
  await put(
    XLSX,
    sampleXlsx([
      {
        name: 'Budget',
        rows: [
          ['Team', 'Budget'],
          ['Platform', 120],
          ['Docs', 40],
        ],
      },
    ]),
  );
  await put(DOCX, sampleDocx([{ heading: 'Summary' }, { paragraph: 'Revenue grew 8%.' }]));
  await put(PDF, samplePdf([['Report']]));
  await put(CSV, 'team,cost\nPlatform,31\nDocs,12\n');
  git(h.repo, ['add', DIR]);
  git(h.repo, ['commit', '-q', '-m', 'docs: add the report files']);
  // The working tree changes every file after the commit.
  await put(
    XLSX,
    sampleXlsx([
      {
        name: 'Budget',
        rows: [
          ['Team', 'Budget'],
          ['Platform', 130],
          ['Docs', 40],
          ['Design', 20],
        ],
      },
    ]),
  );
  await put(DOCX, sampleDocx([{ heading: 'Summary' }, { paragraph: 'Revenue grew 11%.' }]));
  await put(PDF, samplePdf([['Report'], ['Appendix']]));
  await put(CSV, 'team,cost\nPlatform,34\nDocs,12\n');
}, T);

afterAll(async () => {
  await h?.dispose();
}, T);

describe('files over real git (FR-ASSET-12..14, D-40)', () => {
  it(
    'previews the working tree and a revision of a workbook',
    async () => {
      const now = await h.services.files.preview({ path: XLSX, rev: null });
      expect(now).toMatchObject({ type: { kind: 'spreadsheet', label: 'Excel workbook' }, rev: null });
      expect(now.size).toBeGreaterThan(500);
      expect(now.content).toMatchObject({
        kind: 'table',
        sheets: [
          {
            name: 'Budget',
            rows: [
              ['Team', 'Budget'],
              ['Platform', '130'],
              ['Docs', '40'],
              ['Design', '20'],
            ],
          },
        ],
      });
      const head = await h.services.files.preview({ path: XLSX, rev: 'HEAD' });
      expect(head.content).toMatchObject({
        kind: 'table',
        sheets: [
          {
            rows: [
              ['Team', 'Budget'],
              ['Platform', '120'],
              ['Docs', '40'],
            ],
          },
        ],
      });
    },
    T,
  );

  it(
    'hands Word documents to the viewer frame keyed by their git blob id, and PDFs over as bytes',
    async () => {
      const head = (b: Uint8Array) => new TextDecoder().decode(b.slice(0, 5));
      expect(h.services.files.viewerUrl).toBe('gitedit-render://office/index.html');
      const doc = await h.services.files.preview({ path: DOCX, rev: null });
      expect(doc.content).toMatchObject({ kind: 'office', format: 'docx' });
      // The key the frame keeps what it rendered under is the content's git blob id: the working tree's computed,
      // a revision's from git.
      expect(doc.content.kind === 'office' && doc.content.key).toBe(git(h.repo, ['hash-object', DOCX]).trim());
      const committed = await h.services.files.preview({ path: DOCX, rev: 'HEAD' });
      expect(committed.content.kind === 'office' && committed.content.key).toBe(git(h.repo, ['rev-parse', `HEAD:${DOCX}`]).trim());
      // The simple view for when the frame cannot show it.
      const simple = await h.services.files.preview({ path: DOCX, rev: null }, { simple: true });
      expect(simple.content.kind === 'document' && simple.content.html).toContain('<h1>Summary</h1>');
      const pdf = await h.services.files.preview({ path: PDF, rev: null });
      expect(pdf).toMatchObject({ type: { kind: 'pdf' }, content: { kind: 'pdf' } });
      expect(pdf.content.kind === 'pdf' && head(pdf.content.data)).toBe('%PDF-');
      // A cache-busting token follows once the watcher reported a change in the working tree (on Windows it can report the
      // fixture's files after the repository opened).
      expect(pdf.url).toMatch(/^gitedit-asset:\/\/[a-z0-9-]+\/worktree\/docs\/reports\/report\.pdf(?:\?v=[0-9a-z]+)?$/);
      expect(pdf.size).toBeGreaterThan(300);
      expect((await h.services.files.preview({ path: PDF, rev: 'HEAD' })).content.kind).toBe('pdf');
    },
    T,
  );

  it(
    'compares two versions of a table row by row',
    async () => {
      const c = await h.services.files.compare({ path: XLSX, rev: 'HEAD' }, { path: XLSX, rev: null });
      expect(c.tables?.sheets[0]).toMatchObject({ name: 'Budget', status: 'changed', counts: { added: 1, removed: 0, changed: 1 } });
      expect(c.tables?.sheets[0]?.rows.find((r) => r.op === 'changed')).toMatchObject({ old: 1, new: 1, cells: [1] });
      const added = await h.services.files.compare(null, { path: CSV, rev: null });
      expect(added.old).toBeNull();
      expect(added.tables?.sheets[0]?.status).toBe('added');
    },
    T,
  );

  it(
    'diffs files with both versions for the Preview view and the text of Office files for the Text view',
    async () => {
      // The commit was made with git itself: read the status again.
      await h.git.core.refresh();
      const docx = await h.services.git.fileDiff({ group: 'unstaged', path: DOCX });
      expect(docx.file).toEqual({ kind: 'document', old: { path: DOCX, rev: ':' }, new: { path: DOCX, rev: null } });
      expect(docx.binary).not.toBeNull();
      expect(docx).toMatchObject({ additions: 1, deletions: 1 });
      expect(docx.source.some((r) => r.kind === 'add' && r.runs.map((x) => x.text).join('') === 'Revenue grew 11%.')).toBe(true);
      const pdf = await h.services.git.fileDiff({ group: 'unstaged', path: PDF });
      expect(pdf.file).toMatchObject({ kind: 'pdf', old: { rev: ':' }, new: { rev: null } });
      expect(pdf.source).toEqual([]);
      const csv = await h.services.git.fileDiff({ group: 'unstaged', path: CSV });
      expect(csv.file).toMatchObject({ kind: 'table' });
      expect(csv).toMatchObject({ additions: 1, deletions: 1, binary: null });
    },
    T,
  );

  it(
    'says when a file is not in a version',
    async () => {
      await expect(h.services.files.preview({ path: `${DIR}/nope.xlsx`, rev: null })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(h.services.files.preview({ path: `${DIR}/nope.csv`, rev: 'HEAD' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    },
    T,
  );
});
