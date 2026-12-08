/**
 * Shared by repo.test.ts and repo-branches.test.ts (one file was split so Vitest runs the parts side by side):
 * repositories opened for a test file and disposed after it.
 */
import { afterAll } from 'vitest';
import { cleanupTempDirs, openRepo } from './node';

export const repos: { dispose(): void }[] = [];

export async function open(dir: string, o: Parameters<typeof openRepo>[1] = {}) {
  const r = await openRepo(dir, o);
  repos.push(r.repo);
  return r;
}

export const dec = (b: Uint8Array) => new TextDecoder().decode(b);

export async function waitFor(cond: () => boolean, ms = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Disposes the repositories {@link open} opened, and the temp folders, after the tests of the file that calls it. */
export function useRepoCleanup(): void {
  afterAll(async () => {
    for (const r of repos) r.dispose();
    await cleanupTempDirs();
  });
}
