/** Test helpers that run the real git CLI in temp directories (never in the repository under development). */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const STABLE = [
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.safecrlf=false',
  '-c',
  'merge.conflictStyle=merge',
  '-c',
  'diff.algorithm=myers',
  '-c',
  'color.ui=never',
];

export function git(args: readonly string[], cwd?: string): { code: number; stdout: string; stderr: string } {
  const r = spawnSync('git', [...STABLE, ...args], { cwd, encoding: 'utf8', env: { ...process.env, LANGUAGE: 'C', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1' } });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export const hasGit = (() => {
  try {
    return git(['--version']).code === 0;
  } catch {
    return false;
  }
})();

export function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'gedf-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `git merge-file -p` output and its conflict count. */
export function gitMergeFile(
  base: string,
  mine: string,
  theirs: string,
  o: { diff3?: boolean; dir?: string; markerSize?: number } = {},
): { text: string; conflicts: number } {
  const run = (dir: string) => {
    writeFileSync(join(dir, 'base.txt'), base);
    writeFileSync(join(dir, 'mine.txt'), mine);
    writeFileSync(join(dir, 'theirs.txt'), theirs);
    const args = [
      'merge-file',
      '-p',
      ...(o.diff3 ? ['--diff3'] : []),
      ...(o.markerSize !== undefined ? [`--marker-size=${o.markerSize}`] : []),
      '-L',
      'mine',
      '-L',
      'base',
      '-L',
      'theirs',
      'mine.txt',
      'base.txt',
      'theirs.txt',
    ];
    const r = git(args, dir);
    if (r.code < 0 || r.code > 127) throw new Error(`git merge-file failed: ${r.stderr}`);
    return { text: r.stdout, conflicts: r.code };
  };
  return o.dir ? run(o.dir) : withTempDir(run);
}

/** Changes of `git diff --no-index -U0` as xdiff changes (`i1`, `chg1`, `i2`, `chg2`). */
export function gitDiffChanges(a: string, b: string, dir: string): { i1: number; chg1: number; i2: number; chg2: number }[] {
  writeFileSync(join(dir, 'a.txt'), a);
  writeFileSync(join(dir, 'b.txt'), b);
  const r = git(['diff', '--no-index', '--no-indent-heuristic', '-U0', 'a.txt', 'b.txt'], dir);
  const out: { i1: number; chg1: number; i2: number; chg2: number }[] = [];
  for (const m of r.stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const s1 = Number(m[1]);
    const c1 = m[2] === undefined ? 1 : Number(m[2]);
    const s2 = Number(m[3]);
    const c2 = m[4] === undefined ? 1 : Number(m[4]);
    out.push({ i1: c1 === 0 ? s1 : s1 - 1, chg1: c1, i2: c2 === 0 ? s2 : s2 - 1, chg2: c2 });
  }
  return out;
}

/** Unified diff text of `git diff --no-index -U<n>` (hunk part only). */
export function gitUnified(a: string, b: string, dir: string, context = 3): string {
  writeFileSync(join(dir, 'a.txt'), a);
  writeFileSync(join(dir, 'b.txt'), b);
  const r = git(['diff', '--no-index', '--no-indent-heuristic', `-U${context}`, 'a.txt', 'b.txt'], dir);
  const i = r.stdout.indexOf('\n@@');
  return i < 0 ? '' : r.stdout.slice(i + 1);
}

/** Deterministic PRNG (mulberry32) for generated cases. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
