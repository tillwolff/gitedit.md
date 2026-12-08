import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { sampleDocx, samplePdf, samplePng, samplePptx, sampleXlsx } from '@gitedit/preview/testing';
import { NOT_BUILT, built, go, launch, openFolder, unexpectedErrors, type Launched } from './support';

/**
 * Files that are not pages in the built app (FR-ASSET-12..14, D-40), under the production CSP with Trusted Types
 * enforced: the PDF comes through `gitedit-asset://` and pdf.js draws it in its own worker (URL through the
 * `gitedit-worker` policy), Word and PowerPoint files render in the viewer frame (`gitedit-render://office/`: another
 * origin, no network; docx-preview, pptx-renderer), Excel files are read by the host and converted in the markdown
 * worker, and the diff of a workbook lines both versions up. No console errors on the way.
 */
test.setTimeout(180_000);

const DIR = 'docs/reports';
const route = (path: string) => `#/file?path=${encodeURIComponent(path)}`;

let l: Launched | null = null;

test.beforeAll(async () => {
  test.skip(!built(), NOT_BUILT);
  l = await launch('clean');
  mkdirSync(join(l.repo, DIR), { recursive: true });
  writeFileSync(join(l.repo, DIR, 'report.pdf'), samplePdf([['Quarterly report', 'Revenue grew 11%.'], ['Appendix']]));
  writeFileSync(
    join(l.repo, DIR, 'summary.docx'),
    sampleDocx([{ heading: 'Q3 summary' }, { paragraph: 'Revenue grew 11%.', bold: ' Ahead of plan.' }, { picture: samplePng(40, 20) }]),
  );
  writeFileSync(
    join(l.repo, DIR, 'kickoff.pptx'),
    samplePptx([{ title: 'Q4 kickoff', bullets: ['Where we are', { text: 'Revenue +11%', level: 1 }], picture: samplePng(32, 24) }, { title: 'Goals' }]),
  );
  writeFileSync(
    join(l.repo, DIR, 'budget.xlsx'),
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
  l.git('add', DIR);
  l.git('-c', 'core.hooksPath=.nohooks', 'commit', '-q', '-m', 'e2e: report files');
  writeFileSync(
    join(l.repo, DIR, 'budget.xlsx'),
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
  await openFolder(l);
});

test.afterAll(async () => {
  await l?.app.close().catch(() => {});
});

test('pdf.js draws a PDF from the repository under the production CSP', async () => {
  const win = l!.win;
  await go(win, route(`${DIR}/report.pdf`));
  await expect(win.getByTestId('screen-file')).toBeVisible({ timeout: 30_000 });
  await expect(win.getByRole('toolbar', { name: 'PDF' })).toContainText('2 pages', { timeout: 30_000 });
  await expect
    .poll(
      () =>
        win
          .locator('[data-testid="file-pdf-page"] canvas')
          .first()
          .evaluate((c: HTMLCanvasElement) => {
            const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
            let n = 0;
            for (let i = 0; i < d.length; i += 4) if (d[i]! < 128 && d[i + 3]! > 0) n++;
            return n;
          }),
      { timeout: 30_000 },
    )
    .toBeGreaterThan(200);
  // F37: pdf.js's text layer (createElement and textContent only, so Trusted Types allow it) and find over it.
  await expect(win.getByTestId('file-pdf-text').first().getByText('Revenue grew 11%.')).toHaveCount(1, { timeout: 30_000 });
  await win.getByRole('searchbox', { name: 'Find in PDF' }).fill('revenue');
  await expect(win.getByTestId('file-pdf-find-count')).toHaveText('1 of 1');
  await expect
    .poll(() => win.evaluate(() => (CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.get('ge-pdf-match-current')?.size ?? 0))
    .toBe(1);
});

test('Word and PowerPoint files render in the sandboxed viewer frame', async () => {
  const win = l!.win;
  await go(win, route(`${DIR}/summary.docx`));
  const frame = () => win.frameLocator('[data-testid="file-office"] iframe');
  await expect(win.locator('[data-testid="file-office"] iframe')).toHaveAttribute('src', 'gitedit-render://office/index.html');
  await expect(frame().locator('section.docx')).toHaveCount(1, { timeout: 30_000 });
  await expect(frame().getByText('Q3 summary')).toBeVisible();
  await expect(frame().locator('img[src^="data:image/png"]')).toHaveCount(1);
  await expect(win.getByRole('toolbar', { name: 'Document' })).toContainText('1 page');
  await go(win, route(`${DIR}/kickoff.pptx`));
  await expect(frame().getByText('Q4 kickoff')).toBeVisible({ timeout: 30_000 });
  await expect(frame().getByText('Revenue +11%')).toBeVisible();
  await expect(win.getByRole('toolbar', { name: 'Slides' })).toContainText('2 slides');
  // The frame cannot reach the network: its CSP has no connect-src and the app's network filter blocks the rest.
  const blocked = await frame()
    .locator('body')
    .evaluate(async () => {
      try {
        await fetch('https://example.com/');
        return false;
      } catch {
        return true;
      }
    });
  expect(blocked).toBe(true);
});

test('Excel files are read in the markdown worker', async () => {
  const win = l!.win;
  await go(win, route(`${DIR}/budget.xlsx`));
  const table = win.getByRole('table', { name: 'budget.xlsx' });
  await expect(table.getByRole('cell', { name: 'Design' })).toBeVisible({ timeout: 30_000 });
});

test('the diff of a workbook shows both versions with the rows lined up', async () => {
  const win = l!.win;
  await go(win, `#/changes?group=unstaged&path=${encodeURIComponent(`${DIR}/budget.xlsx`)}`);
  const compare = win.getByTestId('file-compare');
  await expect(compare.getByTestId('file-compare-summary')).toHaveText('1 row added · 1 row changed', { timeout: 30_000 });
  await expect(compare.getByRole('table', { name: 'After, Budget' }).locator('.is-add .is-changed').first()).toHaveText('130');
  // The only errors: the CSP refusing the network probe of the viewer frame above.
  expect(unexpectedErrors(l!.errors).filter((e) => !e.includes('https://example.com/'))).toEqual([]);
});
