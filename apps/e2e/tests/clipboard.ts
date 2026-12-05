import { mkdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';

/**
 * The system clipboard is one per machine, and the web and electron projects run at the same time, each with its own
 * workers. The diagram editor's copy and paste go through that clipboard: draw.io copies the selected shapes as text
 * and reads them back on paste. When another test copied between a test's copy and its paste, or had the clipboard
 * open while it pasted (Windows lets one process at a time open it), the paste added nothing.
 *
 * `withClipboard` runs a copy-and-paste step while no other test process does. The lock is a folder in the OS temp
 * folder: creating it succeeds for exactly one process. A lock older than a minute was left by a run that was killed
 * and is taken over.
 */
const LOCK = join(tmpdir(), 'gitedit-e2e-clipboard.lock');
const STALE_MS = 60_000;

export async function withClipboard<T>(step: () => Promise<T>, timeoutMs = 45_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await mkdir(LOCK);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const held = await stat(LOCK).then(
        (s) => Date.now() - s.mtimeMs,
        () => 0,
      );
      if (held > STALE_MS) await rm(LOCK, { recursive: true, force: true });
      else if (Date.now() > deadline) throw new Error(`Another test held the clipboard for more than ${timeoutMs / 1000} s (${LOCK}).`);
      else await new Promise((done) => setTimeout(done, 100));
    }
  }
  try {
    return await step();
  } finally {
    await rm(LOCK, { recursive: true, force: true });
  }
}

/**
 * Presses Ctrl+V and waits until `pasted` (a locator for what the paste adds) counts `expected`. Windows' clipboard
 * history, and any other app watching the clipboard, opens it right after every copy; a paste at that moment reads
 * nothing (Chromium gives up after a few milliseconds) although the keys reached the editor. So when nothing arrived
 * within 3 s, and the count is still exactly one short, it pastes once more. A paste that went to another frame
 * (the hidden render instance) fails both times.
 */
export async function paste(page: Page, pasted: Locator, expected: number): Promise<void> {
  await page.keyboard.press('Control+V');
  const arrived = await expect(pasted)
    .toHaveCount(expected, { timeout: 3_000 })
    .then(
      () => true,
      () => false,
    );
  if (arrived) return;
  await expect(pasted, 'nothing was pasted').toHaveCount(expected - 1);
  console.warn('[clipboard] the paste read nothing from the clipboard; pasting again');
  await page.keyboard.press('Control+V');
  await expect(pasted).toHaveCount(expected);
}
