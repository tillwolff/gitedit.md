import { describe, expect, it } from 'vitest';
import {
  betaForCommit,
  websiteNotesRef,
  branchProblem,
  isChannelVersion,
  localBetaVersion,
  nextBetaVersion,
  publishedVersions,
  releaseBranch,
  versionOfBranch,
} from '../lib/release.mjs';

/**
 * The release scripts' rules (D-41, docs/RELEASING.md): which branch ships which channel, and the beta's versions,
 * which must only ever grow so installed betas always update.
 */

describe('nextBetaVersion', () => {
  it('starts betas at the planned release (#187) at beta.1 and counts up from the published ones', () => {
    expect(nextBetaVersion('0.11.0', [])).toBe('0.11.0-beta.1');
    expect(nextBetaVersion('0.11.0', ['0.11.0-beta.1', '0.11.0-beta.2'])).toBe('0.11.0-beta.3');
    expect(nextBetaVersion('0.11.0', ['0.11.0-beta.9', '0.11.0-beta.10', '0.11.0-beta.2'])).toBe('0.11.0-beta.11');
    expect(nextBetaVersion('1.0.0', [])).toBe('1.0.0-beta.1');
  });

  it('moves to a new patch target, and keeps counting when a newer beta already shipped', () => {
    expect(nextBetaVersion('0.11.1', ['0.11.0-beta.1', '0.11.0-beta.2'])).toBe('0.11.1-beta.1');
    expect(nextBetaVersion('0.11.1', ['0.11.0-beta.2', '0.12.0-beta.1', '0.12.0-beta.2'])).toBe('0.12.0-beta.3');
  });

  it('never goes below a published beta, and ignores what is not a beta', () => {
    expect(nextBetaVersion('0.11.0', ['0.13.0-beta.4', '0.11.0-beta.2'])).toBe('0.13.0-beta.5');
    expect(nextBetaVersion('0.11.0', ['0.11.0', 'v0.11.0-beta.7', '', '0.11.0-beta'])).toBe('0.11.0-beta.1');
    expect(() => nextBetaVersion('0.11.0-beta.1', [])).toThrow(/production version/);
  });

  it('builds local betas as beta.0, older than every beta that is shipped', () => {
    expect(localBetaVersion('0.11.0')).toBe('0.11.0-beta.0');
    expect(isChannelVersion('beta', localBetaVersion('0.11.0'))).toBe(true);
  });
});

describe('uploads and website refreshes (#187)', () => {
  const sha = 'a'.repeat(40);
  const production = { versions: { '1.0.0': { windows: { commit: sha } } } };
  const beta = { versions: { '1.0.1-beta.1': { windows: { commit: sha } } } };
  const manifests = { production, beta };

  it('only reuses the beta number from this exact commit after an interrupted release', () => {
    expect(betaForCommit(sha, [], beta)).toBe('1.0.1-beta.1');
    expect(betaForCommit(sha.slice(0, 39) + 'b', ['invalid-beta.1'], beta)).toBeUndefined();
    expect(betaForCommit(sha, ['1.0.1-beta.2'], { versions: {} })).toBe('1.0.1-beta.2');
    expect(() => betaForCommit(sha, ['1.0.1-beta.2'], beta)).toThrow(/disagree/);
  });

  it('deploys an independent website from tagged releases only', () => {
    expect(websiteNotesRef(manifests, ['v1.0.0', 'v1.0.1-beta.1'])).toBe('refs/tags/v1.0.0');
    expect(websiteNotesRef({ production, beta: { versions: {} } }, ['v1.0.0'])).toBe('refs/tags/v1.0.0');
    expect(() => websiteNotesRef(manifests, ['v1.0.0'])).toThrow(/beta/);
    expect(() => websiteNotesRef(manifests, ['v1.0.1-beta.1'])).toThrow(/production/);
  });

  it('lets the releasing workflow refresh only its own pending version before tagging', () => {
    expect(websiteNotesRef(manifests, ['v1.0.1-beta.1'], sha)).toBe(sha);
    expect(websiteNotesRef(manifests, ['v1.0.0'], '', '1.0.1-beta.1')).toBe('refs/tags/v1.0.0');
    expect(() => websiteNotesRef(manifests, ['v1.0.0'], '', '1.0.1-beta.2')).toThrow(/disagree/);
    expect(() => websiteNotesRef(manifests, [], 'stable')).toThrow(/commit/);
  });
});

describe('release branches', () => {
  it('names release branches after the version, and reads the version back', () => {
    expect(releaseBranch('production', '0.11.0')).toBe('release/0.11.0');
    expect(releaseBranch('beta', '0.12.0-beta.3')).toBe('beta/0.12.0-beta.3');
    expect(versionOfBranch('beta', 'beta/0.12.0-beta.3')).toBe('0.12.0-beta.3');
    expect(versionOfBranch('production', 'release/0.11.0')).toBe('0.11.0');
    for (const [channel, branch] of [
      ['beta', 'beta/0.12.0'],
      ['beta', 'release/0.12.0-beta.3'],
      ['production', 'release/0.11.0-beta.1'],
      ['production', 'develop'],
    ] as const) {
      expect(versionOfBranch(channel, branch)).toBeNull();
    }
  });

  it('ships production from stable or its release branch, and the beta from beta or its branch', () => {
    expect(branchProblem('production', 'release/0.11.0', '0.11.0')).toBeNull();
    expect(branchProblem('production', 'stable', '0.11.0')).toBeNull();
    expect(branchProblem('beta', 'beta/0.12.0-beta.3', '0.12.0-beta.3')).toBeNull();
    expect(branchProblem('beta', 'beta', '0.12.0-beta.3')).toBeNull();
    expect(branchProblem('production', 'release/0.10.2', '0.11.0')).toMatch(/release branch of 0.10.2/);
    expect(branchProblem('production', 'develop', '0.11.0')).toMatch(/release\/0.11.0 or stable/);
    expect(branchProblem('beta', 'develop', '0.12.0-beta.3')).toMatch(/beta\/0.12.0-beta.3 or beta/);
    expect(branchProblem('beta', 'feature/x', '0.12.0-beta.3')).toMatch(/not from feature\/x/);
    expect(branchProblem('beta', '', '0.12.0-beta.3')).toMatch(/detached HEAD/);
  });
});

describe('publishedVersions', () => {
  it('lists the versions of every download, newest first, for the redirects', () => {
    const build = { size: 1 };
    const manifest = {
      versions: { '0.12.0-beta.2': { windows: build }, '0.12.0-beta.10': { windows: build, 'linux-deb': build }, '0.11.0-beta.4': { windows: build } },
    };
    expect(publishedVersions(manifest)).toEqual({ windows: ['0.12.0-beta.10', '0.12.0-beta.2', '0.11.0-beta.4'], 'linux-deb': ['0.12.0-beta.10'] });
  });
});
