/**
 * Test-only Node adapters for the git driver: a ProcessRunner over node:child_process (kills the process tree on
 * abort), a minimal FileSystem over node:fs, and isolated git environments (no user/system config, no credential
 * helpers, so tests never open GCM dialogs or pick up signing settings).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import {
  GitEditError,
  type DirEntry,
  type FileStat,
  type FileSystem,
  type ProcessHandle,
  type ProcessResult,
  type ProcessRunner,
  type RelPath,
  type SpawnOptions,
} from '@gitedit/platform';
import { createCliGitEngine, type CliGitEngineOptions } from '../../src/index';

export const isWindows = process.platform === 'win32';

function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (isWindows) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
  else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // gone
      }
    }
  }
}

function mergeEnv(env?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

export interface TestRunner extends ProcessRunner {
  /** Pids of children killed through an abort signal. */
  readonly killed: number[];
  readonly calls: { command: string; args: readonly string[] }[];
}

export function createTestRunner(): TestRunner {
  const killed: number[] = [];
  const calls: { command: string; args: readonly string[] }[] = [];
  const start = (command: string, args: readonly string[], o: Omit<SpawnOptions, 'stdin' | 'maxBuffer'>) => {
    calls.push({ command, args });
    return spawn(command, [...args], { cwd: o.cwd, env: mergeEnv(o.env), windowsHide: true, detached: !isWindows, stdio: ['pipe', 'pipe', 'pipe'] });
  };
  const runner: TestRunner = {
    killed,
    calls,
    run(command, args, o) {
      return new Promise<ProcessResult>((resolve, reject) => {
        const started = Date.now();
        let child: ReturnType<typeof spawn>;
        try {
          child = start(command, args, o);
        } catch (e) {
          // Like platform-node: only ENOENT means the program is missing (ENAMETOOLONG/E2BIG are not "git not found").
          reject(new GitEditError((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'NOT_FOUND' : 'IO_ERROR', String(e)));
          return;
        }
        const out: Buffer[] = [];
        let err = '';
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => {
          if (child.pid !== undefined) killed.push(child.pid);
          killTree(child.pid);
          finish(() => reject(new GitEditError('CANCELLED', 'The operation was cancelled.')));
        };
        const finish = (f: () => void) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          o.signal?.removeEventListener('abort', onAbort);
          f();
        };
        child.stdout!.on('data', (d: Buffer) => out.push(d));
        child.stderr!.setEncoding('utf8');
        child.stderr!.on('data', (d: string) => (err += d));
        child.on('error', (e: NodeJS.ErrnoException) => finish(() => reject(new GitEditError(e.code === 'ENOENT' ? 'NOT_FOUND' : 'IO_ERROR', e.message))));
        child.on('close', (code, signal) =>
          finish(() =>
            resolve({
              exitCode: code ?? -1,
              signal: signal ?? null,
              stdout: new Uint8Array(Buffer.concat(out)),
              stderr: err,
              durationMs: Date.now() - started,
            }),
          ),
        );
        if (o.signal) {
          if (o.signal.aborted) onAbort();
          else o.signal.addEventListener('abort', onAbort, { once: true });
        }
        if (o.timeoutMs) {
          timer = setTimeout(() => {
            killTree(child.pid);
            finish(() => reject(new GitEditError('TIMEOUT', 'Timed out.')));
          }, o.timeoutMs);
        }
        child.stdin!.on('error', () => {});
        if (o.stdin !== undefined) child.stdin!.end(o.stdin);
        else child.stdin!.end();
      });
    },
    spawn(command, args, o): ProcessHandle {
      const child = start(command, args, o);
      const exited = new Promise<{ exitCode: number; signal: string | null }>((resolve) => {
        child.on('error', () => resolve({ exitCode: -1, signal: null }));
        child.on('close', (code, signal) => resolve({ exitCode: code ?? -1, signal: signal ?? null }));
      });
      child.stdin!.on('error', () => {});
      child.stderr!.setEncoding('utf8');
      const onAbort = () => {
        if (child.pid !== undefined) killed.push(child.pid);
        killTree(child.pid);
      };
      o.signal?.addEventListener('abort', onAbort, { once: true });
      void exited.then(() => o.signal?.removeEventListener('abort', onAbort));
      return {
        pid: child.pid,
        write: (d) => {
          child.stdin!.write(d);
        },
        endInput: () => child.stdin!.end(),
        onStdout: (cb) => child.stdout!.on('data', (d: Buffer) => cb(new Uint8Array(d.buffer, d.byteOffset, d.byteLength))),
        onStderr: (cb) => child.stderr!.on('data', (d: string) => cb(d)),
        exited,
        kill: () => killTree(child.pid),
      };
    },
    async which(command) {
      const r = spawnSync(isWindows ? 'where' : 'which', [command], { encoding: 'utf8', windowsHide: true });
      if (r.status !== 0) return null;
      return r.stdout.split(/\r?\n/)[0]?.trim() || null;
    },
  };
  return runner;
}

function nfError(e: unknown, p: string): never {
  const code = (e as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') throw new GitEditError('NOT_FOUND', `${p} does not exist.`);
  if (code === 'EEXIST') throw new GitEditError('ALREADY_EXISTS', `${p} exists.`);
  throw new GitEditError('IO_ERROR', String(e));
}

/** Minimal FileSystem rooted at an absolute directory (enough for the git driver). */
export async function createTestFileSystem(root: string): Promise<FileSystem> {
  const abs = (p: RelPath) => (p === '' ? root : nodePath.join(root, ...p.split('/')));
  const stat = async (p: RelPath): Promise<FileStat | null> => {
    try {
      const s = await fsp.stat(abs(p));
      return { path: p, kind: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other', size: s.size, mtimeMs: Math.floor(s.mtimeMs), ino: s.ino };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw e;
    }
  };
  const readDir = async (p: RelPath): Promise<DirEntry[]> => {
    try {
      const es = await fsp.readdir(abs(p), { withFileTypes: true });
      return es
        .map((e) => ({ name: e.name, kind: e.isDirectory() ? ('dir' as const) : e.isFile() ? ('file' as const) : ('other' as const) }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch (e) {
      return nfError(e, p);
    }
  };
  const fs: FileSystem = {
    caps: {
      caseSensitive: !isWindows && process.platform !== 'darwin',
      unicodeNormalizing: false,
      symlinks: true,
      execBit: !isWindows,
      dirRename: 'atomic',
      watch: 'native',
      trash: false,
    },
    stat,
    statMany: (ps) => Promise.all(ps.map(stat)),
    async readFile(p) {
      try {
        return new Uint8Array(await fsp.readFile(abs(p)));
      } catch (e) {
        return nfError(e, p);
      }
    },
    async readMany(ps, o) {
      const m = new Map<RelPath, Uint8Array>();
      for (const p of ps) {
        try {
          const bytes = new Uint8Array(await fsp.readFile(abs(p)));
          m.set(p, o?.maxBytes !== undefined && bytes.length > o.maxBytes ? bytes.subarray(0, o.maxBytes) : bytes);
        } catch {
          // omitted
        }
      }
      return m;
    },
    async writeFile(p, d, o) {
      if (o?.mkdirp) await fsp.mkdir(nodePath.dirname(abs(p)), { recursive: true });
      await fsp.writeFile(abs(p), d);
      return (await stat(p))!;
    },
    readDir,
    async *walk(p) {
      const entries = await readDir(p);
      for (const e of entries) {
        const child = p === '' ? e.name : `${p}/${e.name}`;
        if (e.kind === 'dir') yield* fs.walk(child);
        else yield child;
      }
    },
    async mkdir(p, o) {
      await fsp.mkdir(abs(p), { recursive: o?.recursive ?? false });
    },
    async rename(from, to) {
      await fsp.mkdir(nodePath.dirname(abs(to)), { recursive: true });
      await fsp.rename(abs(from), abs(to));
    },
    async remove(p, o) {
      try {
        await fsp.rm(abs(p), { recursive: o?.recursive ?? false, force: false, maxRetries: 3 });
      } catch (e) {
        nfError(e, p);
      }
    },
    async trueCase(p) {
      return (await stat(p)) ? p : null;
    },
  };
  return fs;
}

/** A temp dir with short path (Windows MAX_PATH). */
const created: string[] = [];

export function tempDir(prefix = 'ge-'): string {
  const d = realpathSync.native(mkdtempSync(nodePath.join(realpathSync.native(tmpdir()), prefix)));
  created.push(d);
  return d;
}

/** Removes the temp dirs created by this test file (best effort; Windows may still hold handles briefly). */
export async function cleanupTempDirs(): Promise<void> {
  await new Promise((r) => setTimeout(r, 100));
  for (const d of created.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // left for the OS to clean up
    }
  }
}

let isolated: { env: Record<string, string>; dir: string } | null = null;

/** Isolated git environment: empty global config file (identity + defaults), no system config, no helpers. */
export function isolatedGitEnv(): Record<string, string> {
  if (isolated) return isolated.env;
  const dir = tempDir('ge-home-');
  const cfg = nodePath.join(dir, 'gitconfig');
  writeFileSync(
    cfg,
    [
      '[user]',
      '\tname = Test User',
      '\temail = test@example.com',
      '[init]',
      '\tdefaultBranch = main',
      '[commit]',
      '\tgpgsign = false',
      '[tag]',
      '\tgpgsign = false',
      '[core]',
      '\tautocrlf = false',
      '\tfsmonitor = false',
      ...(isWindows ? ['\tlongpaths = true'] : []),
      '[advice]',
      '\tdetachedHead = false',
      '[protocol "file"]',
      '\tallow = always',
      '',
    ].join('\n'),
  );
  const env = {
    GIT_CONFIG_GLOBAL: cfg,
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: dir,
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  };
  // The fixture generator and helper git calls inherit process.env.
  Object.assign(process.env, env);
  delete process.env.GIT_ASKPASS;
  delete process.env.SSH_ASKPASS;
  isolated = { env, dir };
  return env;
}

/** Runs git synchronously for test setup (outside the engine). */
export function git(cwd: string, args: readonly string[], o: { input?: string | Uint8Array; env?: Record<string, string> } = {}): string {
  isolatedGitEnv();
  return execFileSync('git', [...args], {
    cwd,
    env: { ...process.env, ...o.env },
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(o.input !== undefined ? { input: o.input } : {}),
  }).replace(/\n$/, '');
}

/**
 * Moves a ref into `packed-refs` (or adds it there), without a loose ref file. For names Windows cannot use as a file
 * name, such as `say"hi`: git allows them, but `git branch` fails on Windows because it writes `refs/heads/say"hi`.
 * `gitDir` is the `.git` folder (or a bare repository); `oid` defaults to the loose ref's value, which is then deleted.
 */
export function packRef(gitDir: string, ref: string, oid?: string): void {
  const file = nodePath.join(gitDir, 'packed-refs');
  const lines = existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l !== '' && !l.startsWith('#'))
    : [];
  const loose = nodePath.join(gitDir, ...ref.split('/'));
  const value = oid ?? readFileSync(loose, 'utf8').trim();
  // Peeled lines (`^<oid>`) belong to the ref above them; keep each ref with its peeled line while sorting.
  const entries: string[][] = [];
  for (const l of lines)
    if (l.startsWith('^') && entries.length > 0) entries.at(-1)!.push(l);
    else entries.push([l]);
  const kept = entries.filter((e) => e[0]!.slice(41) !== ref);
  kept.push([`${value} ${ref}`]);
  kept.sort((a, b) => (a[0]!.slice(41) < b[0]!.slice(41) ? -1 : 1));
  writeFileSync(file, `# pack-refs with: peeled fully-peeled sorted \n${kept.flat().join('\n')}\n`);
  rmSync(loose, { force: true });
}

/** Like {@link git} but returns the status instead of throwing. */
export function gitTry(cwd: string, args: readonly string[]): { status: number; stdout: string; stderr: string } {
  isolatedGitEnv();
  const r = spawnSync('git', [...args], { cwd, env: process.env, encoding: 'utf8', windowsHide: true });
  return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

export function makeEngine(o: Partial<CliGitEngineOptions> = {}) {
  const env = isolatedGitEnv();
  const runner = o.runner ?? createTestRunner();
  return {
    runner: runner as TestRunner,
    engine: createCliGitEngine({ runner, openFileSystem: createTestFileSystem, env: { ...env, ...o.env }, cwd: tmpdir(), ...o }),
  };
}

/** Creates a repo with an initial commit; returns its path. */
export function initRepo(files: Record<string, string> = { 'README.md': '# Hello\n' }, o: { branch?: string } = {}): string {
  const dir = tempDir();
  git(dir, ['init', '-q', '-b', o.branch ?? 'main']);
  writeFiles(dir, files);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'initial']);
  return dir;
}

export function writeFiles(dir: string, files: Record<string, string | Uint8Array>): void {
  for (const [p, c] of Object.entries(files)) {
    const full = nodePath.join(dir, ...p.split('/'));
    mkdirSync(nodePath.dirname(full), { recursive: true });
    writeFileSync(full, c);
  }
}

export async function openRepo(dir: string, o: Partial<CliGitEngineOptions> = {}) {
  const { engine, runner } = makeEngine(o);
  const loc = await engine.discover(dir);
  if (!loc) throw new Error(`not a repo: ${dir}`);
  const repo = await engine.open(loc);
  return { engine, runner, repo, loc };
}
