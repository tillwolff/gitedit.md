import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// Exercise the real CLI against a disposable repository. No tags, network, or edits to this checkout (#187).
const script = resolve(import.meta.dirname, '../release-commit.mjs');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com' },
  }).trim();
}

describe('promotion and merge-back (#187, D-50)', () => {
  it.each([
    ['website', 'develop', 'pin-website'],
    ['release', 'stable', 'select-release'],
  ])('pins %s to a first-parent commit before running project code (#187, D-50)', (workflow, branch, anchor) => {
    const yaml = readFileSync(resolve(import.meta.dirname, `../../.github/workflows/${workflow}.yml`), 'utf8');
    const script = yaml.split(`run: &${anchor} |\n`)[1]?.split('\n      - ')[0];
    expect(script).toContain('git switch --detach');
    expect(yaml).toContain(`ref: refs/heads/${branch}`);
    expect(yaml).not.toMatch(/^ {10}ref: \$\{\{ (?:steps\.source|needs\.(?:commit|check))\.outputs\./m);

    const repo = mkdtempSync(join(tmpdir(), 'gitedit-pin-'));
    dirs.push(repo);
    git(repo, 'init', '-q', '-b', branch);
    git(repo, 'commit', '-qs', '--allow-empty', '-m', 'approved');
    const approved = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-qb', 'increment/change');
    git(repo, 'commit', '-qs', '--allow-empty', '-m', 'topic');
    const topic = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', branch);
    git(repo, 'merge', '--signoff', '--no-ff', '-m', 'reviewed merge', 'increment/change');
    const merged = git(repo, 'rev-parse', 'HEAD');

    // Run the workflow's actual Bash block. Git supplies its own Bash on Windows.
    const select = (source: string) =>
      spawnSync('git', ['-c', 'alias.pin-source=!bash -eo pipefail -s', 'pin-source'], {
        cwd: repo,
        env: { ...process.env, SOURCE: source },
        input: script,
        encoding: 'utf8',
      });
    for (const invalid of [topic, 'HEAD', `${approved}\n${merged}`]) {
      expect(select(invalid).stdout).toContain('::error::');
      expect(git(repo, 'rev-parse', 'HEAD')).toBe(merged);
    }
    expect(select(merged).status).toBe(0);
    expect(select(approved).status).toBe(0);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(approved);
  });

  it('skips a site-only merge, consumes only released fragments, preserves newer notes and retries the release', () => {
    const repo = mkdtempSync(join(tmpdir(), 'gitedit-root-'));
    dirs.push(repo);
    const run = (...args: string[]) =>
      execFileSync(process.execPath, [script, ...args], {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, GITEDIT_REPO_ROOT: repo, RELEASE_MAJOR: '', GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '' },
      });
    const file = (name: string, text: string) => {
      const path = join(repo, name);
      mkdirSync(resolve(path, '..'), { recursive: true });
      writeFileSync(path, text);
    };
    const commit = (subject: string) => {
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-s', '-m', subject);
    };
    git(repo, 'init', '-q', '-b', 'develop');
    copyFileSync(resolve(import.meta.dirname, '../../package.json'), join(repo, 'package.json'));
    file('apps/desktop/package.json', '{\n  "version": "0.10.1"\n}\n');
    file('docs/RELEASE_NOTES.md', '## Next\n\n## 0.10.1 (2026-10-20)\n\nMaintenance.\n');
    commit('base');
    file('apps/website/index.html', 'Website');
    commit('site');
    expect(run('apply', '--base', 'HEAD^1', '--published', '0.10.1')).toContain('No app changes');
    expect(git(repo, 'status', '--porcelain')).toBe('');
    git(repo, 'checkout', '-q', '-b', 'increment/refactor');
    file('packages/git/src/main.ts', 'technical');
    commit('internal refactor');
    git(repo, 'checkout', '-q', 'develop');
    git(repo, 'merge', '--signoff', '--no-ff', '-m', 'Merge pull request #123 from owner/increment/refactor', 'increment/refactor');
    const preview = run('plan', '--base', 'HEAD^1', '--beta');
    expect(preview).toContain('0.10.2-beta.1');
    expect(preview).toContain('#123');
    file('apps/web/index.html', 'feature');
    file('docs/changes/search.new.md', 'Search the repository.');
    commit('feature');
    git(repo, 'branch', 'stable');
    file('docs/changes/next.fixed.md', 'Another fix.');
    commit('later fix');
    git(repo, 'checkout', '-q', 'stable');
    const apply = () => run('apply', '--base', 'HEAD^1', '--published', '0.10.1', '--date', '2026-12-06');
    expect(apply()).toContain('0.11.0 (minor)');
    expect(git(repo, 'diff', '--name-only')).toContain('docs/changes/search.new.md');
    commit('chore(desktop): release 0.11.0');
    expect(apply()).toContain('Ship 0.11.0 again');
    expect(git(repo, 'status', '--porcelain')).toBe('');
    git(repo, 'checkout', '-q', 'develop');
    git(repo, 'merge', '--signoff', '--no-ff', '-m', 'Merge stable into develop', 'stable');
    expect(git(repo, 'ls-files', 'docs/changes')).toBe('docs/changes/next.fixed.md');
    expect(run('notes', '0.11.0').trim()).toBe('### New\n\n- Search the repository.');
    expect(readFileSync(join(repo, 'apps/desktop/package.json'), 'utf8')).toContain('0.11.0');
  });
});
