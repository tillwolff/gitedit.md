// @vitest-environment node
/// <reference types="node" />
/**
 * Line endings git converts on checkout (NFR-10 "preserve LF/CRLF"): the repository stores LF, the working tree has
 * CRLF, through `.gitattributes` `*.md text eol=crlf` or `core.autocrlf=true` (Git for Windows' default). What GitEdit
 * writes from a stored version has the line endings git would check out:
 * - Restore this version (FR-GIT-09) restores an older version with CRLF, and restoring the version the page already
 *   has changes nothing.
 * - Finish merge (FR-GIT-07) writes the resolved pages with the CRLF git checked the conflicted files out with, and
 *   finishes under `core.safecrlf=true`, where git refuses to stage an LF file it would check out with CRLF.
 *
 * `core.autocrlf` reaches git through the environment (`GIT_CONFIG_COUNT`), so no git config file is written; the
 * fixture's own `core.autocrlf=false` gives way to it.
 */
import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitHarness, git, shaOf, until, type GitHarness } from './gitHarness';

const T = 90_000;
const DEPLOY = 'docs/guides/deploy.md';
const GLOSSARY = 'docs/glossary.md';

const crlfLines = (s: string) => (s.match(/\r\n/g) ?? []).length;
const lfOnly = (s: string) => (s.match(/(?<!\r)\n/g) ?? []).length;
const read = (h: GitHarness, path: string) => readFileSync(join(h.repo, path), 'utf8');

/**
 * Commits the fixture's work, then `.gitattributes` with eol=crlf, and checks every file out again, as a fresh clone has
 * them. The attributes commit renormalizes (`git add --renormalize`, as git's documentation says to after changing
 * `text`): the fixture stores a few pages with CRLF, and a CRLF blob under `text eol=crlf` is a change whose `git status`
 * depends on timing. git compares the content only when the stat data cannot be trusted (a file written in the same
 * second as the index), so these pages would show as changed in some runs and not in others.
 */
function checkOutWithCrlf(h: GitHarness, o: { renormalize?: boolean } = {}): void {
  git(h.repo, ['add', '-A']);
  git(h.repo, ['commit', '-q', '--no-verify', '--allow-empty', '-m', 'wip']);
  writeFileSync(join(h.repo, '.gitattributes'), '*.md text eol=crlf\n');
  git(h.repo, ['add', '.gitattributes']);
  if (o.renormalize !== false) git(h.repo, ['add', '--renormalize', '.']);
  git(h.repo, ['commit', '-q', '--no-verify', '-m', 'attributes']);
  checkOutAgain(h);
}

function checkOutAgain(h: GitHarness): void {
  git(h.repo, ['rm', '-r', '-q', '--cached', '.']);
  git(h.repo, ['reset', '-q', '--hard']);
}

/** Sets `core.autocrlf=true` (and more) for every git process this test file starts, until the returned function runs. */
function gitConfigEnv(pairs: Record<string, string>): () => void {
  const entries = Object.entries(pairs);
  const keys = ['GIT_CONFIG_COUNT', ...entries.flatMap((_, i) => [`GIT_CONFIG_KEY_${i}`, `GIT_CONFIG_VALUE_${i}`])];
  const saved = new Map(keys.map((k) => [k, process.env[k]]));
  process.env['GIT_CONFIG_COUNT'] = String(entries.length);
  entries.forEach(([k, v], i) => {
    process.env[`GIT_CONFIG_KEY_${i}`] = k;
    process.env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

describe('Restore this version in a CRLF working tree (eol=crlf)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('clean');
    checkOutWithCrlf(h);
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'restores an older version with the CRLF line endings git checks it out with',
    async () => {
      expect(lfOnly(read(h, DEPLOY))).toBe(0);
      await h.services.pages.restoreRevision(DEPLOY, shaOf(h.manifest, '7d3a1f2'));
      const after = read(h, DEPLOY);
      expect({ crlf: crlfLines(after) > 10, lfOnly: lfOnly(after) }).toEqual({ crlf: true, lfOnly: 0 });
      // The restored version, as git sees it: exactly the stored one (git converts CRLF back on add).
      expect(git(h.repo, ['diff', '--quiet', shaOf(h.manifest, '7d3a1f2'), '--', DEPLOY])).toBe('');
    },
    T,
  );

  it(
    'restoring the version the page already has changes nothing',
    async () => {
      const before = readFileSync(join(h.repo, GLOSSARY));
      const head = git(h.repo, ['rev-parse', 'HEAD']).trim();
      const applied = await h.services.pages.restoreRevision(GLOSSARY, head);
      expect(applied.message).toMatch(/already matches/);
      expect(readFileSync(join(h.repo, GLOSSARY)).equals(before)).toBe(true);
    },
    T,
  );
});

describe('Restore this version with core.autocrlf=true', () => {
  let h: GitHarness;
  let restoreEnv = () => {};
  beforeAll(async () => {
    h = await createGitHarness('clean');
    restoreEnv = gitConfigEnv({ 'core.autocrlf': 'true' });
    checkOutAgain(h);
  }, 120_000);
  afterAll(async () => {
    restoreEnv();
    await h?.dispose();
  }, 60_000);

  it(
    'keeps the CRLF line endings git checked the page out with',
    async () => {
      expect(lfOnly(read(h, DEPLOY))).toBe(0);
      await h.services.pages.restoreRevision(DEPLOY, shaOf(h.manifest, '7d3a1f2'));
      const after = read(h, DEPLOY);
      expect({ crlf: crlfLines(after) > 10, lfOnly: lfOnly(after) }).toEqual({ crlf: true, lfOnly: 0 });
    },
    T,
  );
});

/** The files `git status` lists as changed. */
const changedFiles = (h: GitHarness) =>
  git(h.repo, ['status', '--porcelain'])
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3))
    .sort();

/**
 * The Merge board's merge (main into docs/deploy-guide, 2 conflicts in Deploy to production, 1 in Glossary), resolved and
 * finished. `setAside`: the changed files git lists first, which the app shows too and sets aside during the merge.
 */
async function mergeAndFinish(h: GitHarness, setAside: readonly string[] = []): Promise<string> {
  // What there is to set aside, for git (whatever the timing) and then for the app.
  expect(changedFiles(h)).toEqual(setAside);
  await until(() => {
    const c = h.services.git.changes.get();
    if (!c || c.summary.changeCount !== setAside.length) throw new Error(`changes not as git lists them yet: ${JSON.stringify(c?.summary)}`);
  });
  expect(await h.services.merge.start({ from: 'main', into: 'docs/deploy-guide' }).result).toEqual({ conflicts: 3 });
  const m = h.services.merge;
  await until(() => {
    if (m.session.get()?.conflictsTotal !== 3) throw new Error('no merge session yet');
  });
  // git checked the conflicted file out with CRLF too.
  expect(lfOnly(read(h, DEPLOY))).toBe(0);
  const [c1, c2] = (await m.conflictedPage(DEPLOY)).regions;
  await m.resolve(DEPLOY, c1!.id, { kind: 'mine' });
  await m.resolve(DEPLOY, c2!.id, { kind: 'theirs' });
  await m.resolve(GLOSSARY, (await m.conflictedPage(GLOSSARY)).regions[0]!.id, { kind: 'theirs' });
  return m.finish().result.then(
    (x) => `finished ${x.branch}`,
    (e: unknown) => `failed ${(e as { code?: string }).code}: ${(e as Error).message}`,
  );
}

describe('Finish merge in a CRLF working tree (eol=crlf)', () => {
  let h: GitHarness;
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
    checkOutWithCrlf(h);
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'writes the resolved pages with the CRLF line endings git checked them out with',
    async () => {
      expect(await mergeAndFinish(h)).toBe('finished docs/deploy-guide');
      const deploy = read(h, DEPLOY);
      const glossary = read(h, GLOSSARY);
      expect({ deploy: lfOnly(deploy), glossary: lfOnly(glossary) }).toEqual({ deploy: 0, glossary: 0 });
      expect(crlfLines(deploy)).toBeGreaterThan(10);
      // The merge commit has what was decided, as git stores it (LF), and nothing is left to commit.
      expect(git(h.repo, ['status', '--porcelain'])).toBe('');
      expect(git(h.repo, ['show', `HEAD:${GLOSSARY}`])).not.toContain('\r');
    },
    T,
  );
});

describe('Finish merge in a CRLF working tree with pages the repository stores with CRLF (eol=crlf)', () => {
  // Not renormalized, as in many repositories that added the attribute later: a CRLF blob under `text eol=crlf` is a
  // change once git compares the content, which it does when the stat data differs from the index's. An older mtime
  // makes git compare it in every run, so these pages show as changed every time (and are set aside during the merge).
  let h: GitHarness;
  let stored: string[] = [];
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
    checkOutWithCrlf(h, { renormalize: false });
    stored = git(h.repo, ['ls-files', '--eol'])
      .split('\n')
      .filter((l) => /^i\/(?:crlf|mixed)\s/.test(l))
      .map((l) => l.slice(l.indexOf('\t') + 1))
      .sort();
    const past = new Date(Date.now() - 60_000);
    for (const p of stored) utimesSync(join(h.repo, p), past, past);
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 60_000);

  it(
    'writes the resolved pages with CRLF and leaves the pages stored with CRLF as git lists them',
    async () => {
      expect(stored.length).toBeGreaterThan(0);
      expect(stored).not.toContain(DEPLOY);
      expect(stored).not.toContain(GLOSSARY);
      expect(await mergeAndFinish(h, stored)).toBe('finished docs/deploy-guide');
      const deploy = read(h, DEPLOY);
      expect({ deploy: lfOnly(deploy), glossary: lfOnly(read(h, GLOSSARY)) }).toEqual({ deploy: 0, glossary: 0 });
      expect(crlfLines(deploy)).toBeGreaterThan(10);
      // The resolved pages are committed; the pages stored with CRLF are listed as before, nothing else.
      expect(changedFiles(h)).toEqual(stored);
      expect(git(h.repo, ['show', `HEAD:${GLOSSARY}`])).not.toContain('\r');
    },
    T,
  );
});

describe('Finish merge with core.autocrlf=true and core.safecrlf=true', () => {
  let h: GitHarness;
  let restoreEnv = () => {};
  beforeAll(async () => {
    h = await createGitHarness('merge-ready');
    git(h.repo, ['add', '-A']);
    git(h.repo, ['commit', '-q', '--no-verify', '--allow-empty', '-m', 'wip']);
    restoreEnv = gitConfigEnv({ 'core.autocrlf': 'true', 'core.safecrlf': 'true' });
    checkOutAgain(h);
  }, 120_000);
  afterAll(async () => {
    restoreEnv();
    await h?.dispose();
  }, 60_000);

  it(
    'finishes the merge',
    async () => {
      expect(await mergeAndFinish(h)).toBe('finished docs/deploy-guide');
      expect(lfOnly(read(h, GLOSSARY))).toBe(0);
    },
    T,
  );
});
