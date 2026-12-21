/** GitHub remote parsing and browser compare URLs (D-13): "Open pull request" opens {@link githubCompareUrl}. */

export interface ProviderRepoRef {
  readonly provider: 'github';
  /** `github.com` or a GHES host. */
  readonly host: string;
  readonly owner: string;
  readonly name: string;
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
  const parts = trimTrailingSlashes(path.replace(/^\/+/, '').replace(/\.git$/, '')).split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { provider: 'github', host: host.toLowerCase(), owner: parts[0], name: parts[1] };
}

/** `s` without trailing `/`; a scan instead of `/\/+$/`, which rescans every run of `/` (#196, CodeQL js/polynomial-redos). */
function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === '/') end--;
  return s.slice(0, end);
}

/** `https://github.com/acme/platform/compare/main...docs/deploy-guide?expand=1` ("Open pull request"). */
export function githubCompareUrl(ref: ProviderRepoRef, base: string, head: string): string {
  const enc = (s: string) => s.split('/').map(encodeURIComponent).join('/');
  return `https://${ref.host}/${ref.owner}/${ref.name}/compare/${enc(base)}...${enc(head)}?expand=1`;
}
