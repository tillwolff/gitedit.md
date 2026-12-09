/// <reference types="node" />
/**
 * Shared by the git-services*.test.ts files (one file was split so Vitest runs the parts side by side): the harness on
 * the design fixture (`--state changes`) that some of them share between their tests, and helpers that wait for its state.
 */
import { afterAll, beforeAll } from 'vitest';
import type { ChangesView, GitStateView } from '../../src/services/types';
import { createGitHarness, until, type GitHarness } from './gitHarness';

export let h: GitHarness;

export const T = 60_000;

export const state = (pred: (s: GitStateView) => boolean = () => true) =>
  until(() => {
    const s = h.services.git.state.get();
    if (!s || !pred(s)) throw new Error(`git state not as expected: ${JSON.stringify(s)}`);
    return s;
  });

export const changes = (pred: (c: ChangesView) => boolean) =>
  until(() => {
    const c = h.services.git.changes.get();
    if (!c || !pred(c)) throw new Error(`changes not as expected: ${JSON.stringify(c?.summary)}`);
    return c;
  });

export const paths = (c: ChangesView, g: keyof ChangesView['groups']) => c.groups[g].map((e) => e.path);

/** Creates {@link h} before the tests of the file that calls it and disposes it after them. */
export function useSharedHarness(): void {
  beforeAll(async () => {
    h = await createGitHarness('changes');
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);
}
