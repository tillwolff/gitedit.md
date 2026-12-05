import { describe, expect, it } from 'vitest';
import { createCliGitEngine, githubCompareUrl, parseGitHubRemote, statusLetter, type StatusEntry } from '../src/index';

const entry = (e: Partial<StatusEntry>): StatusEntry => ({ path: 'docs/a.md', kind: 'tracked', index: 'unmodified', worktree: 'unmodified', ...e });

describe('status letters', () => {
  it('collapses porcelain states with the documented precedence', () => {
    expect(statusLetter(entry({ worktree: 'modified' }))).toBe('M');
    expect(statusLetter(entry({ index: 'added' }))).toBe('A');
    expect(statusLetter(entry({ kind: 'untracked' }))).toBe('A');
    expect(statusLetter(entry({ index: 'renamed', worktree: 'modified' }))).toBe('R');
    expect(statusLetter(entry({ index: 'deleted' }))).toBe('D');
    expect(statusLetter(entry({ kind: 'unmerged', index: 'unmerged', worktree: 'unmerged' }))).toBe('U');
    expect(statusLetter(entry({}))).toBeNull();
  });
});

describe('GitHub remotes', () => {
  it('parses https, scp-like and ssh URLs', () => {
    const ref = { provider: 'github', host: 'github.com', owner: 'acme', name: 'platform' };
    expect(parseGitHubRemote('https://github.com/acme/platform.git')).toEqual(ref);
    expect(parseGitHubRemote('git@github.com:acme/platform.git')).toEqual(ref);
    expect(parseGitHubRemote('ssh://git@github.com/acme/platform')).toEqual(ref);
    expect(parseGitHubRemote('https://gitlab.com/acme/platform.git')).toBeNull();
    expect(parseGitHubRemote('not a url')).toBeNull();
  });

  it('builds compare URLs', () => {
    const ref = parseGitHubRemote('git@github.com:acme/platform.git')!;
    expect(githubCompareUrl(ref, 'main', 'docs/deploy-guide')).toBe('https://github.com/acme/platform/compare/main...docs/deploy-guide?expand=1');
  });
});

describe('cli driver', () => {
  it('needs a process runner', () => {
    expect(() => createCliGitEngine({ runner: {} as never })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });
});
