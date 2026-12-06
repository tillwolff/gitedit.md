import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * D-50: the Release workflow's merge job runs the released `release-commit.mjs` (a checkout of stable) against a
 * checkout of the branch it merges into, through `GITEDIT_REPO_ROOT`, so no unreleased code runs in a release.
 */

const script = resolve(import.meta.dirname, '../release-commit.mjs');
const notes = (next: string, released: string) =>
  [
    '# Release notes',
    '',
    'Maintainer notes.',
    '',
    '## Next',
    '',
    next,
    '',
    released,
    '## 0.10.1 (2026-10-20)',
    '',
    '### Fixed',
    '',
    '- Fixed a thing.',
    '',
  ].join('\n');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
}

describe('GITEDIT_REPO_ROOT', () => {
  it('lets release-commit.mjs write and check the release notes of another checkout', () => {
    const repo = mkdtempSync(join(tmpdir(), 'gitedit-root-'));
    dirs.push(repo);
    git(repo, 'init', '-q', '-b', 'develop');
    git(repo, 'config', 'core.autocrlf', 'false');
    // The scripts read the root package.json (the Node version they need).
    copyFileSync(resolve(import.meta.dirname, '../../package.json'), join(repo, 'package.json'));
    mkdirSync(join(repo, 'docs'));
    const notesPath = join(repo, 'docs', 'RELEASE_NOTES.md');
    writeFileSync(notesPath, notes('### New\n\n- A thing.', ''));
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    git(repo, 'checkout', '-q', '-b', 'stable');
    writeFileSync(notesPath, notes('', '## 0.11.0 (2026-12-06)\n\n### New\n\n- A thing.\n'));
    git(repo, 'commit', '-q', '-am', 'chore(desktop): release 0.11.0');
    git(repo, 'checkout', '-q', 'develop');
    writeFileSync(notesPath, notes('### New\n\n- A thing.\n\n### Fixed\n\n- A newer fix.', ''));
    git(repo, 'commit', '-q', '-am', 'newer entry');

    // Both sides changed the release notes, so git stops with a conflict there, as in the workflow.
    expect(() => git(repo, 'merge', '--no-ff', '--no-commit', 'stable')).toThrow('Command failed');
    const env = { ...process.env, GITEDIT_REPO_ROOT: repo };
    execFileSync(process.execPath, [script, 'merge-notes', '0.11.0', 'stable'], { cwd: repo, env, stdio: 'pipe' });
    execFileSync(process.execPath, [script, 'check-merge', '0.11.0', 'stable'], { cwd: repo, env, stdio: 'pipe' });

    const merged = readFileSync(notesPath, 'utf8');
    expect(merged).toMatch(/## Next\n\n### Fixed\n\n- A newer fix\.\n\n## 0\.11\.0 \(2026-12-06\)\n\n### New\n\n- A thing\./);
  });
});
