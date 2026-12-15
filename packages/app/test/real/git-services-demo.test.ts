// @vitest-environment node
/// <reference types="node" />
/**
 * The web demo's repo worker refuses every remote operation (`UNSUPPORTED`, reason `demo`) before it touches anything,
 * so Sync, Fetch and Push answer at once instead of reading the whole repository again first. Here the desktop host
 * core stands in for the demo's worker, with its remote calls refusing as the demo does.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import { createGitHarness, type GitHarness } from './gitHarness';

const T = 120_000;
let reason = 'demo';
const refuse = (): Promise<never> => Promise.reject(new GitEditError('UNSUPPORTED', 'Not here.', { details: { reason } }));

describe('remote operations the web demo refuses', () => {
  let r: GitHarness;
  let statusCalls = 0;
  beforeAll(async () => {
    r = await createGitHarness('changes', {
      hostCalls: (real) => ({
        gitStatus: (...args) => (statusCalls++, real.gitStatus(...args)),
        gitFetch: refuse,
        gitPull: refuse,
        gitPush: refuse,
      }),
    });
  }, T);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);

  const failure = async (p: Promise<unknown>): Promise<unknown> => {
    try {
      await p;
    } catch (err) {
      return err;
    }
    throw new Error('expected the operation to fail');
  };

  it(
    'Sync, Fetch and Push fail with the demo reason and read no status again',
    async () => {
      await r.services.git.workInProgress();
      for (const run of [() => r.services.git.sync(), () => r.services.git.fetch(), () => r.services.git.push()]) {
        const before = statusCalls;
        const err = await failure(run().result);
        expect(isGitEditError(err, 'UNSUPPORTED') && err.details?.['reason']).toBe('demo');
        expect(statusCalls).toBe(before);
      }
    },
    T,
  );

  it(
    'any other failure still reads the repository again (it may have changed half-way)',
    async () => {
      reason = 'not-yet';
      const before = statusCalls;
      const err = await failure(r.services.git.push().result);
      expect(isGitEditError(err, 'UNSUPPORTED') && err.details?.['reason']).toBe('not-yet');
      expect(statusCalls).toBeGreaterThan(before);
    },
    T,
  );
});
