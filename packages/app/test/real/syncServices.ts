/// <reference types="node" />
/**
 * Shared by the sync-services*.test.ts files (one file was split so Vitest runs the parts side by side).
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { git, type GitHarness } from './gitHarness';

export const T = 90_000;

export const enc = (s: string) => new TextEncoder().encode(s);

/** A colleague's commit on the remote branch, from a clone of it. */
export function colleagueCommit(h: GitHarness, change: (other: string) => void, branch = 'docs/deploy-guide'): void {
  const other = join(h.dir, `other-${Math.random().toString(36).slice(2, 8)}`);
  execFileSync('git', ['clone', '-q', '--branch', branch, h.manifest.layout.remote, other], { stdio: 'pipe' });
  change(other);
  git(other, ['add', '-A']);
  git(other, ['-c', 'user.name=Col', '-c', 'user.email=c@example.com', 'commit', '-q', '--no-verify', '-m', 'docs: colleague']);
  git(other, ['push', '-q', 'origin', branch]);
}
