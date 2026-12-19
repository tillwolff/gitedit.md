/**
 * Shared by the adversarial*.test.ts files (one file was split so Vitest runs the parts side by side): repositories
 * opened for a test file and disposed after it, and the runners and helpers that play another tool holding git's locks.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { afterAll } from 'vitest';
import type { ProcessRunner } from '@gitedit/platform';
import { cleanupTempDirs, createTestRunner, git, openRepo, writeFiles } from './node';

export const repos: { dispose(): void }[] = [];

export async function open(dir: string, o: Parameters<typeof openRepo>[1] = {}) {
  const r = await openRepo(dir, o);
  repos.push(r.repo);
  return r;
}

export const dec = (b: Uint8Array) => new TextDecoder().decode(b);

export const read = (dir: string, p: string) => readFileSync(nodePath.join(dir, ...p.split('/')), 'utf8');

export async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of items) out.push(x);
  return out;
}

export async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Holds `<dir>/.git/index.lock` like another tool would and releases it after `ms`. */
export function holdIndexLock(dir: string, ms: number): string {
  const lock = nodePath.join(dir, '.git', 'index.lock');
  writeFileSync(lock, '');
  setTimeout(() => rmSync(lock, { force: true }), ms);
  return lock;
}

/** A runner that runs `before(args)` right before forwarding matching git calls (simulates a concurrent tool). */
export function interposingRunner(match: (args: readonly string[]) => boolean, before: () => void): ProcessRunner & { hits: number } {
  const inner = createTestRunner();
  const r = {
    ...inner,
    hits: 0,
    run(command: string, args: readonly string[], o: Parameters<ProcessRunner['run']>[2]) {
      if (match(args)) {
        r.hits++;
        before();
      }
      return inner.run(command, args, o);
    },
    spawn(command: string, args: readonly string[], o: Parameters<ProcessRunner['spawn']>[2]) {
      if (match(args)) {
        r.hits++;
        before();
      }
      return inner.spawn(command, args, o);
    },
  };
  return r;
}

/**
 * Holds `<dir>/.git/index.lock` while the first git call `arm`ed for runs and releases it as that git exits, before
 * GitEdit can look (another tool's `git status`). `failed` counts the held calls that git refused.
 */
export function lockWhileFirstRuns(dir: string): ProcessRunner & { hits: number; failed: number; arm(match: (args: readonly string[]) => boolean): void } {
  const inner = createTestRunner();
  const lock = nodePath.join(dir, '.git', 'index.lock');
  let match: ((args: readonly string[]) => boolean) | null = null;
  const r = {
    ...inner,
    hits: 0,
    failed: 0,
    arm(m: (args: readonly string[]) => boolean) {
      match = m;
      r.hits = 0;
      r.failed = 0;
    },
    run(command: string, args: readonly string[], o: Parameters<ProcessRunner['run']>[2]) {
      if (!match?.(args)) return inner.run(command, args, o);
      r.hits++;
      if (r.hits > 1) return inner.run(command, args, o);
      writeFileSync(lock, '');
      return inner.run(command, args, o).then(
        (res) => {
          rmSync(lock, { force: true });
          if (res.exitCode !== 0) r.failed++;
          return res;
        },
        (err: unknown) => {
          rmSync(lock, { force: true });
          throw err;
        },
      );
    },
  };
  return r;
}

/** Commits a submodule `theme` (a nested repository, as a docs theme often is) and gives its checkout a local edit. */
export function addDirtySubmodule(dir: string): void {
  const sub = nodePath.join(dir, 'theme');
  mkdirSync(sub);
  git(sub, ['init', '-q', '-b', 'main']);
  writeFiles(sub, { 'layout.html': '<html></html>\n' });
  git(sub, ['add', '-A']);
  git(sub, ['commit', '-q', '-m', 'theme']);
  git(dir, ['update-index', '--add', '--cacheinfo', `160000,${git(sub, ['rev-parse', 'HEAD']).trim()},theme`]);
  git(dir, ['commit', '-q', '-m', 'add theme']);
  writeFiles(sub, { 'layout.html': '<html>local tweak</html>\n', 'scratch.txt': 'build output\n' });
}

/**
 * Makes `<dir>/.git/index.lock` unavailable right after the first `stash push` stored its entry (a
 * reference-transaction hook on the `refs/stash` update), so its working-tree reset fails: `held` creates the lock like
 * another tool's git ("File exists"); `delete-pending` (Windows) leaves a released lock that a scanner's open handle
 * keeps from being deleted ("Permission denied"). It stays until the returned function is called, never for a fixed
 * time: on a loaded machine git's own reset can start later than any fixed time, so a timed lock may already be gone,
 * and a lock that must outlast GitEdit's retries may be gone too early. The returned function lets go and waits until
 * the lock is gone; a test that wants only `stash push` to fail calls it once that returned ({@link releasingAfterPush}).
 */
export function lockAfterStashStored(dir: string, kind: 'held' | 'delete-pending'): () => Promise<void> {
  const gitDir = nodePath.join(dir, '.git');
  const sh = (...p: string[]) => nodePath.join(gitDir, ...p).replace(/\\/g, '/');
  const [lock, fired, ready, released, gone] = [sh('index.lock'), sh('lock-fired'), sh('lock-ready'), sh('lock-released'), sh('lock-gone')];
  // At most two minutes either way, so a test that fails before it lets go leaves no process behind.
  const hold = `i=0; while [ ! -f "${released}" ] && [ $i -lt 2400 ]; do sleep 0.05; i=$((i+1)); done`;
  let body = `: > "${lock}"\n(${hold}; rm -f "${lock}"; : > "${gone}") </dev/null >/dev/null 2>&1 &\n`;
  if (kind === 'delete-pending') {
    writeFileSync(
      nodePath.join(gitDir, 'pending-lock.ps1'),
      [
        `$share = [System.IO.FileShare]'ReadWrite, Delete'`,
        `$a = New-Object System.IO.FileStream('${lock}', [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite, $share, 4096, [System.IO.FileOptions]::DeleteOnClose)`,
        `$b = New-Object System.IO.FileStream('${lock}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)`,
        `$a.Dispose()`,
        `[System.IO.File]::WriteAllText('${ready}', '')`,
        `$i = 0; while (-not (Test-Path -LiteralPath '${released}') -and $i -lt 2400) { Start-Sleep -Milliseconds 50; $i++ }`,
        `$b.Dispose()`,
        `[System.IO.File]::WriteAllText('${gone}', '')`,
        '',
      ].join('\r\n'),
    );
    body = `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${sh('pending-lock.ps1')}" </dev/null >/dev/null 2>&1 &\nwhile [ ! -f "${ready}" ]; do sleep 0.05; done\n`;
  }
  mkdirSync(nodePath.join(gitDir, 'hooks'), { recursive: true });
  writeFileSync(
    nodePath.join(gitDir, 'hooks', 'reference-transaction'),
    `#!/bin/sh\ninput=$(cat)\n[ "$1" = committed ] || exit 0\nprintf '%s\\n' "$input" | grep -Eq '^[0-9a-f]+ [0-9a-f]*[1-9a-f][0-9a-f]* refs/stash$' || exit 0\n[ -f "${fired}" ] && exit 0\n: > "${fired}"\n${body}exit 0\n`,
    { mode: 0o755 },
  );
  // The holder says when the lock is gone: a lock whose delete is pending may already be invisible to `existsSync` on
  // Windows while its last handle is still open. Nothing to wait for when the hook never fired (the test stopped first).
  return async () => {
    writeFileSync(released, '');
    if (!existsSync(fired)) return;
    for (let i = 0; i < 200 && !existsSync(gone); i++) await new Promise((r) => setTimeout(r, 50));
  };
}

/** A runner that lets go of {@link lockAfterStashStored}'s lock once a `stash push` returned. */
export function releasingAfterPush(inner: ProcessRunner, release: () => Promise<void>): ProcessRunner {
  return {
    ...inner,
    run: async (c, a, o) => {
      const res = await inner.run(c, a, o);
      if (a.includes('stash') && a.includes('push')) await release();
      return res;
    },
  };
}

/**
 * Windows: keeps the file `abs` open the way Excel or Word do (no FILE_SHARE_DELETE, so it cannot be deleted), or with
 * `cwd` runs a process (a terminal) whose working directory is the folder `abs` (so it cannot be removed). Resolves
 * once it holds; the returned function lets go and waits for the process to end.
 */
export async function holdOpen(abs: string, as: 'file' | 'cwd'): Promise<() => Promise<void>> {
  const wait = `[Console]::Out.WriteLine('ready'); [void][Console]::In.ReadLine()`;
  const script = as === 'file' ? `$f = [System.IO.File]::Open('${abs}', 'Open', 'Read', 'ReadWrite'); ${wait}; $f.Dispose()` : wait;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    ...(as === 'cwd' ? { cwd: abs } : {}),
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (d: Buffer) => d.toString().includes('ready') && resolve());
    void exited.then(() => reject(new Error(`holding ${abs} failed`)));
  });
  return async () => {
    child.stdin.end('\n');
    await exited;
  };
}

/** Disposes the repositories {@link open} opened, and the temp folders, after the tests of the file that calls it. */
export function useRepoCleanup(): void {
  afterAll(async () => {
    for (const r of repos) r.dispose();
    await cleanupTempDirs();
  });
}
