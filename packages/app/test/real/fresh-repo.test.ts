// @vitest-environment node
/// <reference types="node" />
/**
 * A first-time git user on a fresh machine: a folder made a repository with `git init`, git without the user's name and
 * email, and no remote (FR-GIT-02, FR-GIT-03). What the commit form and Sync tell them, and that it stops once they have
 * followed it.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gitErrorToast } from '../../src/dialogs/branch/flow';
import { describeError } from '../../src/services/errors';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';

const T = 90_000;
const IDENTITY_ENV = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1'];

let h: GitHarness;
let savedGlobal: string | undefined;
beforeAll(async () => {
  h = await createGitHarness('clean');
  // No global identity (a config file that does not exist), and a repository without its own.
  savedGlobal = process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_GLOBAL'] = join(h.dir, 'no-global-config');
  const dir = join(h.dir, 'fresh');
  mkdirSync(join(dir, 'docs'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir], { stdio: 'pipe' });
  writeFileSync(join(dir, 'docs', 'index.md'), '# Welcome\n\nFirst page.\n');
  const opened = await h.services.repositories.open(dir);
  if (opened.kind === 'needs-docs-root') await h.services.repositories.confirmDocsRoot(dir, { root: 'docs', scope: 'local' });
  await until(() => {
    if (!h.services.git.changes.get()?.groups.unstaged.length) throw new Error('the new page is not in Changes yet');
  });
}, 120_000);
afterAll(async () => {
  for (const k of IDENTITY_ENV) delete process.env[k];
  if (savedGlobal !== undefined) process.env['GIT_CONFIG_GLOBAL'] = savedGlobal;
  await h?.dispose();
}, 60_000);

/** The user's global name and email, set outside the repository's .git/config (here through git's environment). */
function setGlobalIdentity(name: string | null, email: string | null): void {
  for (const k of IDENTITY_ENV) delete process.env[k];
  const pairs = [name !== null ? ['user.name', name] : null, email !== null ? ['user.email', email] : null].filter((p): p is string[] => p !== null);
  process.env['GIT_CONFIG_COUNT'] = String(pairs.length);
  pairs.forEach(([k, v], i) => {
    process.env[`GIT_CONFIG_KEY_${i}`] = k;
    process.env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
}

describe('committing without a name and email in git (FR-GIT-02)', () => {
  it(
    'says to tell git the name and email, not that the settings file is broken; the note goes once they are set',
    async () => {
      expect(await h.services.git.commitContext()).toMatchObject({ authorName: null, authorEmail: null });
      const err = await h.services.git.commit({ message: 'docs: first page', signoff: false, all: true }).result.catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'CONFIG_INVALID', details: expect.objectContaining({ reason: 'identity' }) });
      const g = describeError(err);
      expect(g.title).toBe('Tell git your name and email');
      expect(g.message).not.toMatch(/config\.yml/);
      expect(g.actions.map((a) => a.id)).toEqual(['copy-identity-commands', 'dismiss']);

      // A name but no email: still missing, and the commit still fails with the same guide.
      setGlobalIdentity('Ann Writer', null);
      expect(await h.services.git.commitContext()).toMatchObject({ authorName: 'Ann Writer', authorEmail: null });
      const again = await h.services.git.commit({ message: 'docs: first page', signoff: false, all: true }).result.catch((e: unknown) => e);
      expect(describeError(again).title).toBe('Tell git your name and email');

      // Both set globally (outside the watched .git/config): read again without any change in the repository.
      setGlobalIdentity('Ann Writer', 'ann@example.com');
      await h.services.git.refresh();
      expect(h.services.git.state.get()?.identity).toEqual({ name: 'Ann Writer', email: 'ann@example.com' });
      expect(await h.services.git.commitContext()).toMatchObject({ authorName: 'Ann Writer', authorEmail: 'ann@example.com' });
      await h.services.git.commit({ message: 'docs: first page', signoff: false, all: true }).result;
    },
    T,
  );
});

describe('Sync, Pull and Publish in a repository that is not connected to a remote (FR-GIT-03)', () => {
  it(
    'says the repository has no remote, offers nothing that cannot work, and the state says so',
    async () => {
      await until(() => expect(h.services.git.state.get()?.hasRemote).toBe(false));
      for (const run of [() => h.services.git.sync(), () => h.services.git.pull(), () => h.services.git.push(), () => h.services.git.fetch()]) {
        const err = await run().result.then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toMatchObject({ code: 'NO_UPSTREAM', details: expect.objectContaining({ reason: 'no-remote' }) });
        const g = describeError(err);
        expect(g.title).toBe('This repository is not connected to a remote');
        expect(g.actions.map((a) => a.id)).not.toContain('set-upstream');
        expect(gitErrorToast(h.services, err, 'sync').action).toBeUndefined();
      }
      // Connected in a terminal: the state follows (the repository's config changed).
      git(join(h.dir, 'fresh'), ['remote', 'add', 'origin', h.manifest.layout.remote]);
      await until(() => expect(h.services.git.state.get()?.hasRemote).toBe(true));
    },
    T,
  );
});
