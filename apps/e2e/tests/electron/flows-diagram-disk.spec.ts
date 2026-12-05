import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, type FrameLocator, type Locator } from '@playwright/test';
import {
  NOT_BUILT,
  built,
  clickCanvas,
  eventually,
  go,
  launch,
  openFolder,
  pageRoute,
  relaunch,
  repoIdFor,
  repoRoot,
  unexpectedErrors,
  type Launched,
} from './support';

/**
 * Every diagram change on disk, in the built app (`--state clean`; D-36 "Diagrams", FR-REPO-09, NFR-05):
 * - quitting the app or closing its window right after a diagram edit loses nothing: the change is in the file (the
 *   close guard writes the editor's pending change before the host stops), and the next start offers no draft;
 * - another app changes the open diagram: the editor loads it at once with "Reloaded: changed outside GitEdit.md" and
 *   writes nothing back; our own writes are no change on disk; a file deleted on disk stops the writes until "Put it
 *   back";
 * - an edit not written yet meets the other app's change (D-38): other shapes are combined and written; the same shapes
 *   (or a page the other app removed) open the Two versions window, and the choice is written;
 * - a diagram draft an earlier version kept (D-28) is still offered once with both pictures: Restore writes it into the
 *   file through the editor, Discard drops it.
 */
test.setTimeout(240_000);

const PAGE = 'docs/architecture/README.md';
const DIAGRAM = 'docs/architecture/diagrams/overview.drawio.svg';
const fixtures = resolve(repoRoot, 'packages/drawio/test/fixtures');
const cells = (svg: string) => (svg.match(/&lt;mxCell /g) ?? []).length;

let l: Launched | null = null;
const editor = () => l!.win.getByTestId('diagram-editor');
const canvas = (): FrameLocator => editor().frameLocator('iframe');
const file = () => join(l!.repo, DIAGRAM);

/**
 * The editor shows the diagram, and the hidden render instance its writes draw their image in has started (the editor
 * starts it as it opens a `.drawio.svg`; `clickCanvas` waits for its page before it gives the editor the keyboard).
 */
async function editorReady(): Promise<void> {
  await expect(editor()).toBeVisible({ timeout: 20_000 });
  await expect(editor().locator('.ge-diagram__frame:not(.is-hidden) iframe')).toBeVisible({ timeout: 45_000 });
  await expect(canvas().locator('.geDiagramContainer')).toBeVisible({ timeout: 20_000 });
  await expect(l!.win.locator('iframe[title="Diagram renderer"]')).toBeAttached({ timeout: 20_000 });
}

/** The labels draw.io shows on the canvas (one per shape or connector with a label). */
const labels = () => canvas().locator('.geDiagramContainer svg').locator('foreignObject, text');

/**
 * Selects everything on the canvas and duplicates it (a deterministic edit), and waits until draw.io shows the copies.
 * Nothing else is waited for: there is no unsaved state (D-36), and what the edit meets next (a quit, a window close,
 * another app's write) asks draw.io for what it shows, so the edit counts even before draw.io reported it to the
 * editor. The editor writes it 1 s after that report.
 */
async function duplicateAll(): Promise<void> {
  await clickCanvas(l!.win, canvas());
  const before = await labels().count();
  await l!.win.keyboard.press('Control+A');
  await l!.win.keyboard.press('Control+D');
  await expect.poll(() => labels().count(), { message: 'draw.io shows the copies' }).toBeGreaterThan(before);
}

async function openOverview(): Promise<void> {
  await go(l!.win, `${pageRoute(PAGE, 'edit')}&overlay=diagram&o.path=${encodeURIComponent(DIAGRAM)}`);
  await editorReady();
}

/** An `<img>` that loaded a real picture. */
async function expectPicture(img: Locator): Promise<void> {
  await expect(img).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth), { timeout: 30_000 }).toBeGreaterThan(10);
}

/** `svg` with another diagram XML in its `content` attribute (as another app would write it; the picture stays). */
function withXml(svg: string, xml: string): string {
  const escaped = xml.replace(/[&<>"\n]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\n': '&#10;' })[c]!);
  return svg.replace(/ content="[^"]*"/, ` content="${escaped}"`);
}

/** The diagram XML of a `.drawio.svg` (its `content` attribute). */
function svgXml(svg: string): string {
  const root = svg.slice(svg.indexOf('<svg'), svg.indexOf('>', svg.indexOf('<svg')) + 1);
  const named: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
  return / content="([^"]*)"/
    .exec(root)![1]!
    .replace(/&#(\d+);|&#x([0-9a-f]+);|&(lt|gt|quot|apos|amp);/gi, (_m, dec?: string, hex?: string, name?: string) =>
      dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : (named[name ?? ''] ?? ''),
    );
}

/**
 * Puts a diagram draft into the app data store the way GitEdit.md before D-36 kept it (`diagram-drafts/<repoId>/<hash
 * of the id>` → `{ v: 1, draft }`, `packages/app/src/services/diagramDrafts.ts`; the repository id as the host derives
 * it, `repoIdFor` in `apps/desktop/src/host/host-api.ts`). Call it after the app started and before the folder opens.
 */
function seedLegacyDraft(launched: Launched, path: string, xml: string): void {
  const repoId = repoIdFor(launched.repo);
  const dir = join(launched.tmp, 'ud', 'app-data', 'kv');
  mkdirSync(dir, { recursive: true });
  const baseOid = launched.git('hash-object', path).trim();
  const draft = { id: path, target: { kind: 'file', path }, format: 'drawio.svg', baseOid, savedAt: new Date(Date.now() - 3_600_000).toISOString(), xml };
  // `/` is the only character of the key the app data store encodes (`encodeFileKey`).
  writeFileSync(join(dir, `diagram-drafts%2F${repoId}%2F${hashId(path)}.json`), JSON.stringify({ v: 1, draft }));
}

/** `hashId` of `packages/app/src/services/diagramDrafts.ts`: 64-bit FNV-1a in two lanes, 16 hex digits. */
function hashId(id: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x01000193) ^ (a >>> 15);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/** The overview diagram with one more box ("Restored"), as a draft of an earlier version would hold it. */
function draftXml(svg: string): string {
  const box =
    '<mxCell id="e2e-restored" value="Restored" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
    '<mxGeometry x="0" y="240" width="120" height="60" as="geometry" /></mxCell>';
  return svgXml(svg).replace('</root>', `${box}</root>`);
}

test.beforeEach(() => {
  test.skip(!built(), NOT_BUILT);
});

test.afterEach(async () => {
  await l?.close();
  l = null;
});

test('quitting right after a diagram edit loses nothing: the change is in the file, and no draft is offered', async () => {
  l = await launch('clean');
  await openFolder(l);
  const before = readFileSync(file(), 'utf8');
  await openOverview();
  await duplicateAll();
  // Quit at once (Ctrl/Cmd+Q, app.quit()): the close guard writes the pending change before the host stops.
  l = await relaunch(l);
  expect(cells(readFileSync(file(), 'utf8'))).toBeGreaterThan(cells(before));
  await openFolder(l);
  await l.win.waitForTimeout(2000);
  await expect(l.win.getByTestId('recovery-dialog')).toHaveCount(0);
  await expect(l.win.getByTestId('kept-drafts')).toHaveCount(0);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('closing the window right after a diagram edit loses nothing either', async () => {
  l = await launch('clean');
  await openFolder(l);
  const before = readFileSync(file(), 'utf8');
  await openOverview();
  await duplicateAll();
  const closed = l.app.waitForEvent('close');
  await l.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
  await closed;
  expect(cells(readFileSync(file(), 'utf8'))).toBeGreaterThan(cells(before));
  l = await relaunch(l);
  await openFolder(l);
  await l.win.waitForTimeout(2000);
  await expect(l.win.getByTestId('recovery-dialog')).toHaveCount(0);
  // The editor opens the file as it is on disk.
  await openOverview();
  await expect(editor().getByTestId('diagram-disk-note')).toHaveCount(0);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('another app changes the open diagram: it loads at once with a note; a page the edit was on gone there asks; deleted → Put it back', async () => {
  l = await launch('clean');
  await openFolder(l);
  const { win } = l;
  const original = readFileSync(file());
  const twoPages = readFileSync(join(fixtures, 'export-twopage-p2.svg'));
  await openOverview();

  // A different diagram (two pages, "Alpha" and "Beta") written by another app: taken at once, nothing written back.
  copyFileSync(join(fixtures, 'export-twopage-p2.svg'), file());
  await expect(editor().getByTestId('diagram-disk-note')).toHaveText('Reloaded: changed outside GitEdit.md', { timeout: 20_000 });
  await expect(canvas().locator('.gePageTab', { hasText: 'Beta page' })).toBeVisible({ timeout: 15_000 });
  await l.shot('diagram-21-reloaded');
  await win.waitForTimeout(2500);
  expect(readFileSync(file()).equals(twoPages)).toBe(true);

  // An edit not written yet, then the other app writes the original back: the page the edit was on is gone in that
  // version, so the Two versions window asks (D-38). Keeping the version on disk leaves the file as the other app wrote it.
  await duplicateAll();
  writeFileSync(file(), original);
  const asks = win.getByRole('dialog', { name: 'This diagram changed on disk while you were drawing' });
  await expect(asks).toBeVisible({ timeout: 20_000 });
  await expect(asks.getByText(/^Overlap 1 · Page “/)).toBeVisible();
  await asks.getByRole('group', { name: 'Overlap 1, version on disk' }).locator('label', { hasText: 'Use disk version' }).click();
  await asks.getByRole('button', { name: 'Save result' }).click();
  await expect(asks).toHaveCount(0);
  await expect(canvas().locator('.gePageTab', { hasText: 'Beta page' })).toHaveCount(0, { timeout: 20_000 });
  await win.waitForTimeout(2500);
  expect(readFileSync(file()).equals(original)).toBe(true);

  // Our own writes are no change on disk.
  await duplicateAll();
  await expect(editor().getByTestId('diagram-written')).toHaveText('Saved to working tree', { timeout: 15_000 });
  await expect(editor().getByTestId('diagram-disk-note')).toHaveCount(0);
  const written = readFileSync(file(), 'utf8');
  expect(cells(written)).toBeGreaterThan(cells(original.toString('utf8')));
  await win.waitForTimeout(1500);
  await expect(editor().getByTestId('diagram-disk-note')).toHaveCount(0);

  // Deleted by another app: nothing is written until Put it back, which writes the diagram as shown.
  rmSync(file());
  const deleted = editor().getByTestId('diagram-deleted');
  await expect(deleted).toContainText('Deleted outside GitEdit.md', { timeout: 20_000 });
  await duplicateAll();
  await win.waitForTimeout(2000);
  expect(existsSync(file())).toBe(false);
  await l.shot('diagram-22-deleted');
  await deleted.getByRole('button', { name: 'Put it back' }).click();
  await expect(deleted).toHaveCount(0, { timeout: 15_000 });
  await eventually(() => expect(cells(readFileSync(file(), 'utf8'))).toBeGreaterThan(cells(written)));
  await editor().getByRole('button', { name: 'Close' }).click();
  await expect(editor()).toBeHidden();
  // The page under the editor shows the diagram's image: while the file was deleted, loading it again found nothing.
  const deletedImage = /^Failed to load resource: .* 404 .*\/worktree\/docs\/architecture\/diagrams\/overview\.drawio\.svg\?v=/;
  expect(unexpectedErrors(l.errors).filter((e) => !deletedImage.test(e))).toEqual([]);
});

test('an edit not written yet meets another app’s change: other shapes combine on their own, the same shapes ask in the Two versions window (D-38)', async () => {
  l = await launch('clean');
  await openFolder(l);
  const { win } = l;
  const original = readFileSync(file(), 'utf8');
  await openOverview();

  // Every shape duplicated (not written yet), and the other app renames Postgres: both kept, and written.
  await duplicateAll();
  writeFileSync(file(), withXml(original, svgXml(original).replace('value="Postgres"', 'value="Postgres 16"')));
  await expect(editor().getByTestId('diagram-disk-note')).toHaveText('Combined with a change made outside GitEdit.md', { timeout: 20_000 });
  await eventually(() => {
    const t = readFileSync(file(), 'utf8');
    expect(svgXml(t)).toContain('value="Postgres 16"');
    expect(cells(t)).toBeGreaterThan(cells(original));
  });
  await expect(win.getByRole('dialog', { name: /changed on disk/ })).toHaveCount(0);

  // The user deletes everything, the other app renames the web client meanwhile: the window asks about that shape.
  await editor().getByTestId('diagram-written').waitFor({ timeout: 15_000 });
  const before = readFileSync(file(), 'utf8');
  await clickCanvas(win, canvas());
  await win.keyboard.press('Control+A');
  await win.keyboard.press('Delete');
  await expect(labels()).toHaveCount(0);
  const theirs = withXml(before, svgXml(before).replace('value="Web client"', 'value="Browser"'));
  writeFileSync(file(), theirs);
  const dialog = win.getByRole('dialog', { name: 'This diagram changed on disk while you were drawing' });
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByText('Overlap 1 · Shape “Browser”')).toBeVisible();
  await expect(dialog.getByText(/no branch or commit is involved/)).toBeVisible();
  await expectPicture(dialog.getByRole('region', { name: 'On disk' }).getByRole('img'));
  await l.shot('diagram-23-two-versions');
  await win.waitForTimeout(1500);
  expect(readFileSync(file(), 'utf8')).toBe(theirs);
  await dialog.getByRole('group', { name: 'Overlap 1, version on disk' }).locator('label', { hasText: 'Use disk version' }).click();
  await dialog.getByRole('button', { name: 'Save result' }).click();
  await expect(dialog).toHaveCount(0);
  // Only the renamed shape stays: the user deleted the rest, the other app kept it.
  await eventually(() => {
    const xml = svgXml(readFileSync(file(), 'utf8'));
    expect(xml).toContain('value="Browser"');
    expect(xml).not.toContain('value="API gateway"');
  });
  await editor().getByRole('button', { name: 'Close' }).click();
  await expect(editor()).toBeHidden();
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('a diagram draft an earlier version kept: the start shows both pictures; Restore writes it into the file', async () => {
  l = await launch('clean');
  const before = readFileSync(file(), 'utf8');
  seedLegacyDraft(l, DIAGRAM, draftXml(before));
  await openFolder(l);
  const { win } = l;
  const dialog = win.getByTestId('recovery-dialog');
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  const option = dialog.getByRole('option', { name: /overview\.drawio\.svg/ });
  await expect(option).toBeVisible();
  await option.click();
  await expectPicture(dialog.getByTestId('recovery-disk-image'));
  await expectPicture(dialog.getByTestId('recovery-draft-image'));
  await expect(dialog.getByTestId('recovery-notice')).toHaveAttribute('data-disk', 'unchanged');
  await expect(dialog.getByRole('region', { name: 'On disk' })).toBeVisible();
  await expect(dialog.getByRole('region', { name: 'Your draft' })).toBeVisible();
  await l.shot('diagram-20-recovery-pictures');
  expect(readFileSync(file(), 'utf8')).toBe(before);

  await dialog.getByRole('button', { name: 'Restore' }).click();
  await expect(dialog).toBeHidden();
  await editorReady();
  await expect(editor().getByTestId('diagram-written')).toHaveText('Saved to working tree', { timeout: 30_000 });
  const after = readFileSync(file(), 'utf8');
  expect(cells(after)).toBe(cells(before) + 1);
  expect(after).toContain('value=&quot;Restored&quot;');
  await editor().getByRole('button', { name: 'Close' }).click();
  await expect(editor()).toBeHidden();
  await expect(win.getByTestId('kept-drafts')).toHaveCount(0);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});

test('a diagram draft an earlier version kept: Discard drops it and leaves the file', async () => {
  l = await launch('clean');
  const before = readFileSync(file(), 'utf8');
  seedLegacyDraft(l, DIAGRAM, draftXml(before));
  await openFolder(l);
  const { win } = l;
  const dialog = win.getByTestId('recovery-dialog');
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await dialog.getByRole('option', { name: /overview\.drawio\.svg/ }).click();
  await expectPicture(dialog.getByTestId('recovery-draft-image'));
  await dialog.getByRole('button', { name: 'Discard', exact: true }).click();
  const confirm = win.getByRole('alertdialog');
  await expect(confirm).toContainText('Discard the unsaved changes to “overview.drawio.svg”?');
  await confirm.getByRole('button', { name: 'Discard' }).click();
  await expect(dialog).toBeHidden();
  expect(readFileSync(file(), 'utf8')).toBe(before);
  await expect(win.getByTestId('kept-drafts')).toHaveCount(0);
  // The editor opens the file as it is on disk, without a question.
  await openOverview();
  await expect(win.getByTestId('recovery-dialog')).toHaveCount(0);
  await editor().getByRole('button', { name: 'Close' }).click();
  await expect(editor()).toBeHidden();
  expect(readFileSync(file(), 'utf8')).toBe(before);
  expect(unexpectedErrors(l.errors)).toEqual([]);
});
