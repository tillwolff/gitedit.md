import { expect, test, type Page } from '@playwright/test';

/**
 * Files that are not pages, read-only (FR-ASSET-12..14, D-40), in real Chromium against dev:web's sample files
 * (`?files=1`: the Q3 review page and a PDF, Word, Excel, PowerPoint, CSV, SVG, JSON and ZIP file in its folder): a link
 * in Read mode opens the File screen, pdf.js draws the PDF's pages in its own worker, mammoth's output reads like a
 * page, and the diff of a workbook lines both versions up row by row.
 * Owner: app (packages/app/src/files, screens/file) and @gitedit/preview.
 */

const SEARCH = '?latency=0&repo=1&files=1';
const ASSETS = 'docs/reports/q3-review.assets';

test.use({ viewport: { width: 1440, height: 1000 } });

/**
 * The first view of a PDF, a Word document or a presentation waits for its viewer to load (pdf.js, docx-preview,
 * pptx-renderer), which the dev server compiles on first use: about 1 s here, up to 5 s and once more than that on the
 * Windows runner. Waiting as long as loading may take, not the 5 s default, gives the same result on every machine.
 */
const FIRST_LOAD = { timeout: 30_000 };

/** Dark pixels on a canvas: pdf.js drew text, not only the white page. */
async function inkOn(page: Page, selector: string): Promise<number> {
  return page
    .locator(selector)
    .first()
    .evaluate((c: HTMLCanvasElement) => {
      const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i]! < 128 && d[i + 3]! > 0) n++;
      return n;
    });
}

test('a link to a PDF opens the File screen, and pdf.js draws its pages', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`/${SEARCH}#/page?path=${encodeURIComponent('docs/reports/q3-review.md')}&mode=read`);
  await page.getByRole('link', { name: 'Signed report' }).click();
  await expect(page).toHaveURL(/#\/file\?path=docs%2Freports%2Fq3-review\.assets%2Fq3-report\.pdf$/);
  await expect(page.getByTestId('file-kind')).toContainText('PDF document');
  await expect(page.getByRole('toolbar', { name: 'PDF' })).toContainText('2 pages', FIRST_LOAD);
  await expect(page.getByTestId('file-pdf-page')).toHaveCount(2);
  await expect.poll(() => inkOn(page, '[data-testid="file-pdf-page"] canvas')).toBeGreaterThan(200);
  // Zoom in: the page gets wider and is drawn again.
  const before = await page.getByTestId('file-pdf-page').first().boundingBox();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect.poll(async () => (await page.getByTestId('file-pdf-page').first().boundingBox())!.width).toBeGreaterThan(before!.width);
  expect(errors).toEqual([]);
});

test('Word and PowerPoint files show in the viewer frame, and an unchanged file shows again without rendering', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`/${SEARCH}#/file?path=${encodeURIComponent(`${ASSETS}/summary.docx`)}`);
  const frame = () => page.frameLocator('[data-testid="file-office"] iframe');
  // docx-preview: Word's page with its styles.
  await expect(frame().locator('section.docx')).toHaveCount(1, FIRST_LOAD);
  await expect(frame().getByText('Q3 summary')).toBeVisible();
  await expect(frame().getByText('ahead of plan.')).toHaveCSS('font-weight', '700');
  await expect(page.getByRole('toolbar', { name: 'Document' })).toContainText('1 page');
  // Mark what the frame rendered, open a presentation, come back: the frame kept the document.
  await frame()
    .locator('.ge-office--docx')
    .evaluate((el) => el.setAttribute('data-e2e-kept', '1'));
  await page.evaluate((p) => (location.hash = `#/file?path=${encodeURIComponent(p)}`), `${ASSETS}/kickoff.pptx`);
  // pptx-renderer: the slides with the master's bullets.
  await expect(frame().getByText('Q4 kickoff')).toBeVisible(FIRST_LOAD);
  await expect(frame().getByText('Revenue +11%')).toBeVisible();
  await expect(page.getByRole('toolbar', { name: 'Slides' })).toContainText('2 slides');
  await page.goBack();
  await expect(frame().locator('.ge-office--docx[data-e2e-kept="1"]')).toBeVisible();
  await expect(page.getByTestId('file-converting')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('the diff of a Word document shows both versions in viewer frames', async ({ page }) => {
  await page.goto(`/${SEARCH}#/changes?group=unstaged&path=${encodeURIComponent(`${ASSETS}/summary.docx`)}`);
  const compare = page.getByTestId('file-compare');
  await expect(compare.frameLocator('section[aria-label="Before"] iframe').getByText('Revenue grew 8% over the second quarter.')).toBeVisible(FIRST_LOAD);
  await expect(compare.frameLocator('section[aria-label="After"] iframe').getByText('ahead of plan.')).toBeVisible();
});

test('the diff of a workbook shows both versions with the rows lined up', async ({ page }) => {
  await page.goto(`/${SEARCH}#/changes?group=unstaged&path=${encodeURIComponent(`${ASSETS}/budget.xlsx`)}`);
  const compare = page.getByTestId('file-compare');
  await expect(compare.getByTestId('file-compare-summary')).toHaveText('1 row added · 3 rows changed');
  const before = compare.getByRole('table', { name: 'Before, Budget' });
  const after = compare.getByRole('table', { name: 'After, Budget' });
  await expect(after.locator('.is-add .is-changed').first()).toHaveText('101250');
  await expect(before.locator('.is-filler')).toHaveCount(1);
  // Both sides scroll together: the rows stay side by side.
  const rowBefore = await before.locator('.ge-fp-grid__row').nth(3).boundingBox();
  const rowAfter = await after.locator('.ge-fp-grid__row').nth(3).boundingBox();
  expect(Math.round(rowBefore!.y)).toBe(Math.round(rowAfter!.y));
  // Text: the sheet's rows as a line diff.
  await page.getByRole('button', { name: 'Text' }).click();
  await expect(page.getByTestId('diff-panel')).toContainText('Sheet: Budget');
});
