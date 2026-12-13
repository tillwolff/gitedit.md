/**
 * Parity of the web engine's rename detection (src/web/renames.ts, D-12, FR-DIFF-12) with real git: the same commit is
 * diffed by `git diff -M --raw` and by `detectRenames` over the same deleted and added blobs; the pairs and their
 * scores must be identical. The scenario is generated from a fixed seed (deterministic) and covers exact duplicates,
 * same-name moves, edits around the 50% and 75% thresholds, CRLF, binary files, empty files and the 4-candidate cap.
 */
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { detectRenames, type RenameCandidate } from '../src/web/renames';
import { estimateSimilarity, MAX_SCORE, spanHash } from '../src/web/similarity';
import { cleanupTempDirs, git, isolatedGitEnv, tempDir, writeFiles } from './helpers/node';

afterAll(cleanupTempDirs);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS =
  'deploy pipeline staging production rollback incident runbook backend service database failover cache queue worker token review merge branch commit page guide'.split(
    ' ',
  );

function makeText(r: () => number, lines: number): string[] {
  return Array.from({ length: lines }, () => Array.from({ length: 3 + Math.floor(r() * 9) }, () => WORDS[Math.floor(r() * WORDS.length)]).join(' '));
}

function mutate(r: () => number, lines: string[], fraction: number): string[] {
  return lines.map((l) => (r() < fraction ? makeText(r, 1)[0]! : l));
}

interface RenameScenario {
  before: Record<string, string | Uint8Array>;
  after: Record<string, string | Uint8Array>;
}

/** A commit pair with many kinds of renames (fixed seed: every run builds the same files). */
function renameScenario(seed = 20261213): RenameScenario {
  const r = rng(seed);
  const before: Record<string, string | Uint8Array> = {};
  const after: Record<string, string | Uint8Array> = {};
  const join = (ls: string[]) => ls.join('\n') + '\n';
  for (let i = 0; i < 40; i++) {
    const lines = makeText(r, 5 + Math.floor(r() * 60));
    const src = `docs/area-${i % 5}/page-${i}.md`;
    before[src] = join(lines);
    const kind = i % 8;
    // Edits from 0% to 90% of the lines, so scores land on both sides of 50% and 75%.
    const fraction = [0, 0.1, 0.3, 0.45, 0.55, 0.7, 0.9, 0.2][(i * 3) % 8]!; // not i % 8: every kind gets several fractions
    const edited = mutate(r, lines, fraction);
    if (kind === 0) after[`docs/moved/page-${i}.md`] = join(edited); // same name, other folder
    else if (kind === 1) after[`docs/area-${i % 5}/renamed-${i}.md`] = join(edited);
    else if (kind === 2) after[`docs/moved-${i}/page-${i}.md`] = join(edited).replace(/\n/g, '\r\n'); // CRLF
    else if (kind === 3) {
      // deleted, nothing added
    } else after[`guides/g-${i}.md`] = join(edited);
  }
  // Exact duplicates: three sources with the same blob, two destinations (one keeps a source's file name).
  const dup = join(makeText(r, 20));
  before['dup/a/same.md'] = dup;
  before['dup/b/same.md'] = dup;
  before['dup/c/other.md'] = dup;
  after['dup/z/same.md'] = dup;
  after['dup/y/third.md'] = dup;
  // Binary: a NUL early in the file, renamed with a small change.
  const bin = new Uint8Array(4000).map((_, k) => (k * 7 + 3) % 256);
  bin[10] = 0;
  before['assets/logo.bin'] = bin;
  const bin2 = bin.slice();
  bin2[3000] = 1;
  after['assets/brand/logo.bin'] = bin2;
  // Empty files.
  before['empty/a.md'] = '';
  after['empty/b.md'] = '';
  // One source that many destinations resemble: the 4-candidate cap per destination and best-first assignment.
  const base = makeText(r, 40);
  before['hub/base.md'] = join(base);
  for (let k = 0; k < 6; k++) after[`hub/copy-${k}.md`] = join(mutate(r, base, 0.1 + k * 0.08));
  // Pure additions.
  for (let k = 0; k < 5; k++) after[`new/n-${k}.md`] = join(makeText(r, 10));
  return { before, after };
}

/** `git diff -M --raw` between two commits as `from -> to score` lines. */
function gitRenames(dir: string, a: string, b: string, flags: string[] = ['-M']): string[] {
  const out = git(dir, ['diff', '--raw', '-z', ...flags, '--no-abbrev', a, b]);
  const f = out.split('\0');
  const lines: string[] = [];
  for (let i = 0; i < f.length - 1;) {
    const meta = f[i++]!;
    const status = meta.split(' ').pop()!;
    if (status.startsWith('R')) {
      const from = f[i++]!;
      const to = f[i++]!;
      lines.push(`${from} -> ${to} ${Number(status.slice(1))}`);
    } else i++;
  }
  return lines.sort();
}

function candidates(dir: string, status: 'D' | 'A', a: string, b: string): RenameCandidate[] {
  const out = git(dir, ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', `--diff-filter=${status}`, a, b]);
  const f = out.split('\0');
  const list: RenameCandidate[] = [];
  for (let i = 0; i < f.length - 1; i += 2) {
    const [modeA, modeB, oidA, oidB] = f[i]!.slice(1).split(' ');
    const path = f[i + 1]!;
    const oid = status === 'D' ? oidA! : oidB!;
    list.push({
      path,
      oid,
      mode: status === 'D' ? modeA! : modeB!,
      read: async () => new Uint8Array(execFileSync('git', ['cat-file', 'blob', oid], { cwd: dir })),
    });
  }
  return list;
}

describe('rename detection matches git (diffcore-rename)', () => {
  function scenarioRepo(): string {
    isolatedGitEnv();
    const { before, after } = renameScenario();
    const dir = tempDir('gerename-');
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, before);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'before']);
    git(dir, ['rm', '-q', '-r', '.']);
    writeFiles(dir, after);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'after']);
    return dir;
  }

  /** git before 2.44 scored without a file's last chunk (diffcore-delta); the tests compare with the installed git. */
  let legacy: boolean | undefined;
  function legacyGit(): boolean {
    if (legacy === undefined) {
      const m = /(\d+)\.(\d+)/.exec(git(tempDir('gever-'), ['--version']))!;
      legacy = Number(m[1]) < 2 || (Number(m[1]) === 2 && Number(m[2]) < 44);
    }
    return legacy;
  }

  async function ours(dir: string, o: Parameters<typeof detectRenames>[2] = {}) {
    const r = await detectRenames(candidates(dir, 'D', 'HEAD~', 'HEAD'), candidates(dir, 'A', 'HEAD~', 'HEAD'), { legacyLastChunk: legacyGit(), ...o });
    return { limited: r.limited, lines: r.pairs.map((p) => `${p.from} -> ${p.to} ${p.similarity}`).sort() };
  }

  it('pairs the same files with the same scores on a generated scenario', async () => {
    const dir = scenarioRepo();
    const expected = gitRenames(dir, 'HEAD~', 'HEAD');
    expect(expected.length).toBeGreaterThan(20);
    expect((await ours(dir)).lines).toEqual(expected);
  });

  it('matches git with other thresholds, -M100% (exact only) and a rename limit', async () => {
    const dir = scenarioRepo();
    expect((await ours(dir, { minSimilarity: 70 })).lines).toEqual(gitRenames(dir, 'HEAD~', 'HEAD', ['-M70%']));
    expect((await ours(dir, { minSimilarity: 100 })).lines).toEqual(gitRenames(dir, 'HEAD~', 'HEAD', ['-M100%']));
    // -l5: 25 sources times 25 destinations left after the exact and same-name steps is over 5 * 5.
    const limited = await ours(dir, { limit: 5 });
    expect(limited.limited).toBe(true);
    expect(limited.lines).toEqual(gitRenames(dir, 'HEAD~', 'HEAD', ['-M', '-l5']));
  });

  it('scores CRLF-only changes and binary files as git does', async () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const lf = enc('one\ntwo\nthree\n');
    const crlf = enc('one\r\ntwo\r\nthree\r\n');
    const side = (b: Uint8Array, text: boolean) => ({ size: b.length, hash: () => spanHash(b, text) });
    // The CRs are not hashed but count in the size: 14 copied bytes of 17.
    expect(await estimateSimilarity(side(lf, true), side(crlf, true), 0)).toBe(Math.floor((14 * MAX_SCORE) / 17));
    expect(await estimateSimilarity(side(lf, false), side(crlf, false), 0)).toBeLessThan(Math.floor((14 * MAX_SCORE) / 17));
  });
});
