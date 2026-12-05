import { notImplemented } from '@gitedit/platform';
import type { Page } from './types';

/**
 * Git hosting providers (D-13). GitHub only in v1; `@gitedit/provider-github` (deferred) implements this with
 * Octokit. For the MVP, "Open pull request" opens {@link githubCompareUrl} in the browser.
 */

export interface ProviderRepoRef {
  readonly provider: 'github';
  /** `github.com` or a GHES host. */
  readonly host: string;
  readonly owner: string;
  readonly name: string;
}

export interface RepoSummary {
  readonly ref: ProviderRepoRef;
  readonly fullName: string;
  readonly private: boolean;
  readonly defaultBranch: string;
  readonly cloneUrl: string;
  readonly sshUrl: string;
}

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly head: string;
  readonly base: string;
  readonly draft: boolean;
  readonly state: 'open' | 'closed' | 'merged';
}

export interface PullRequestStatus {
  readonly state: PullRequest['state'];
  readonly draft: boolean;
  readonly reviewDecision: 'approved' | 'changes-requested' | 'review-required' | null;
  readonly checks: 'success' | 'failure' | 'pending' | 'none';
  readonly mergeable: 'mergeable' | 'conflicting' | 'unknown';
}

export type WebTarget =
  | { readonly kind: 'repo' }
  | { readonly kind: 'branch'; readonly branch: string }
  | { readonly kind: 'commit'; readonly oid: string }
  | { readonly kind: 'file'; readonly rev: string; readonly path: string }
  | { readonly kind: 'compare'; readonly base: string; readonly head: string }
  | { readonly kind: 'pull'; readonly number: number };

export interface BranchPolicy {
  readonly protected: boolean;
  readonly requiresPR: boolean;
  readonly requiresSignedCommits: boolean;
}

export interface GitProvider {
  readonly id: string;
  /** Parses https, ssh and scp-like remote URLs, including GHES hosts. */
  matchRemote(url: string): ProviderRepoRef | null;
  /** Answer for the askpass bridge; `null` lets git's own helpers handle it. */
  gitCredential(req: { protocol: string; host: string }): Promise<{ username: string; password: string } | null>;
  listRepositories(q: { query?: string; cursor?: string }): Promise<Page<RepoSummary>>;
  getBranchPolicy(r: ProviderRepoRef, branch: string): Promise<BranchPolicy>;
  findPullRequest(r: ProviderRepoRef, head: string): Promise<PullRequest | null>;
  createPullRequest(r: ProviderRepoRef, i: { head: string; base: string; title: string; body?: string; draft?: boolean }): Promise<PullRequest>;
  getPullRequestStatus(r: ProviderRepoRef, n: number): Promise<PullRequestStatus>;
  webUrl(r: ProviderRepoRef, t: WebTarget): string;
}

const SCP_LIKE = /^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)(.+)$/;

/**
 * Parses a GitHub remote URL (`https://github.com/acme/platform.git`, `git@github.com:acme/platform.git`,
 * `ssh://git@github.com/acme/platform`). `hosts` lists accepted hosts (default `['github.com']`).
 */
export function parseGitHubRemote(url: string, hosts: readonly string[] = ['github.com']): ProviderRepoRef | null {
  let host: string;
  let path: string;
  const scp = SCP_LIKE.exec(url);
  if (scp && !url.includes('://')) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    try {
      const u = new URL(url);
      host = u.hostname;
      path = u.pathname;
    } catch {
      return null;
    }
  }
  if (!hosts.includes(host.toLowerCase())) return null;
  const parts = path
    .replace(/^\/+/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
    .split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { provider: 'github', host: host.toLowerCase(), owner: parts[0], name: parts[1] };
}

/** `https://github.com/acme/platform/compare/main...docs/deploy-guide?expand=1` (MVP "Open pull request"). */
export function githubCompareUrl(ref: ProviderRepoRef, base: string, head: string): string {
  const enc = (s: string) => s.split('/').map(encodeURIComponent).join('/');
  return `https://${ref.host}/${ref.owner}/${ref.name}/compare/${enc(base)}...${enc(head)}?expand=1`;
}

/** The provider implementation is deferred (IMPLEMENTATION 3.7/3.10; device flow + Octokit). */
export function createGitHubProvider(): GitProvider {
  return notImplemented('git.createGitHubProvider (deferred: provider-github)');
}
