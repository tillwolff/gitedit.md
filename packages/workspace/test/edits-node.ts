/**
 * Test-only Node ports for the applier integration tests: a FileSystem over node:fs with atomic writes, `ifMtime`,
 * real `trueCase` (case-insensitive volumes) and no silent overwrite on rename; a ProcessRunner for the real git CLI
 * driver (`createCliGitEngine`); isolated git config; short temp dirs (Windows MAX_PATH).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
} from '@gitedit/platform';
import { createCliGitEngine, type CliRepo } from '@gitedit/git';

export const isWindows = process.platform === 'win32';
export const caseInsensitiveVolume = isWindows || process.platform === 'darwin';

function mapErr(e: unknown, p: string): never {
  const code = (e as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') throw new GitEditError('NOT_FOUND', `"${p}" does not exist.`, { details: { path: p } });
  if (code === 'EEXIST' || code === 'ENOTEMPTY') throw new GitEditError('ALREADY_EXISTS', `"${p}" already exists.`, { details: { path: p } });
  throw new GitEditError('IO_ERROR', String(e), { cause: e });
}

export function createNodeFs(root: string): FileSystem {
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
      return mapErr(e, p);
    }
  };
  const trueCase = async (p: RelPath): Promise<RelPath | null> => {
    if (p === '') return '';
    let cur = '';
    for (const seg of p.split('/')) {
      let names: string[];
      try {
        names = (await fsp.readdir(abs(cur))).map(String);
      } catch {
        return null;
      }
      const hit = names.find((n) => n === seg) ?? names.find((n) => n.toLowerCase() === seg.toLowerCase());
      if (hit === undefined) return null;
      cur = cur === '' ? hit : `${cur}/${hit}`;
    }
    return cur;
  };
  const fs: FileSystem = {
    caps: {
      caseSensitive: !caseInsensitiveVolume,
      unicodeNormalizing: process.platform === 'darwin',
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
        return mapErr(e, p);
      }
    },
    async readMany(ps) {
      const m = new Map<RelPath, Uint8Array>();
      for (const p of ps) {
        try {
          m.set(p, new Uint8Array(await fsp.readFile(abs(p))));
        } catch {
          // omitted
        }
      }
      return m;
    },
    async writeFile(p, d, o) {
      if (o?.ifMtime !== undefined) {
        const cur = await stat(p);
        if (o.ifMtime === null ? cur !== null : cur?.mtimeMs !== o.ifMtime)
          throw new GitEditError('CONFLICT', `"${p}" changed on disk.`, { details: { path: p } });
      }
      if (o?.mkdirp) await fsp.mkdir(nodePath.dirname(abs(p)), { recursive: true });
      const tmp = `${abs(p)}.ge-tmp-${process.pid}`;
      try {
        await fsp.writeFile(tmp, d);
        await fsp.rename(tmp, abs(p));
      } catch (e) {
        await fsp.rm(tmp, { force: true });
        mapErr(e, p);
      }
      return (await stat(p))!;
    },
    readDir,
    async *walk(p, o) {
      for (const e of await readDir(p)) {
        const child = p === '' ? e.name : `${p}/${e.name}`;
        if (o?.ignore?.(child, e.kind)) continue;
        if (e.kind === 'dir') {
          if (o?.includeDirs) yield child;
          yield* fs.walk(child, o);
        } else yield child;
      }
    },
    async mkdir(p, o) {
      try {
        await fsp.mkdir(abs(p), { recursive: o?.recursive ?? false });
      } catch (e) {
        mapErr(e, p);
      }
    },
    async rename(from, to, o) {
      const target = await stat(to);
      if (target && !o?.overwrite) {
        const [a, b] = await Promise.all([trueCase(from), trueCase(to)]);
        if (a !== b) throw new GitEditError('ALREADY_EXISTS', `"${to}" already exists.`, { details: { path: to } });
      }
      try {
        await fsp.rename(abs(from), abs(to));
      } catch (e) {
        mapErr(e, from);
      }
    },
    async remove(p, o) {
      try {
        await fsp.rm(abs(p), { recursive: o?.recursive ?? false, force: false, maxRetries: 3 });
      } catch (e) {
        mapErr(e, p);
      }
    },
    trueCase,
  };
  return fs;
}

function mergeEnv(env?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

export function createRunner(): ProcessRunner {
  return {
    run(command, args, o) {
      return new Promise<ProcessResult>((resolve, reject) => {
        const started = Date.now();
        const child = spawn(command, [...args], { cwd: o.cwd, env: mergeEnv(o.env), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        const out: Buffer[] = [];
        let err = '';
        child.stdout.on('data', (d: Buffer) => out.push(d));
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (d: string) => (err += d));
        child.on('error', (e: NodeJS.ErrnoException) => reject(new GitEditError(e.code === 'ENOENT' ? 'NOT_FOUND' : 'IO_ERROR', e.message)));
        child.on('close', (code, signal) =>
          resolve({ exitCode: code ?? -1, signal: signal ?? null, stdout: new Uint8Array(Buffer.concat(out)), stderr: err, durationMs: Date.now() - started }),
        );
        child.stdin.on('error', () => {});
        if (o.stdin !== undefined) child.stdin.end(o.stdin);
        else child.stdin.end();
      });
    },
    spawn(command, args, o): ProcessHandle {
      const child = spawn(command, [...args], { cwd: o.cwd, env: mergeEnv(o.env), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const exited = new Promise<{ exitCode: number; signal: string | null }>((resolve) => {
        child.on('error', () => resolve({ exitCode: -1, signal: null }));
        child.on('close', (code, signal) => resolve({ exitCode: code ?? -1, signal: signal ?? null }));
      });
      child.stdin.on('error', () => {});
      child.stderr.setEncoding('utf8');
      return {
        pid: child.pid,
        write: (d) => void child.stdin.write(d),
        endInput: () => void child.stdin.end(),
        onStdout: (cb) => void child.stdout.on('data', (d: Buffer) => cb(new Uint8Array(d.buffer, d.byteOffset, d.byteLength))),
        onStderr: (cb) => void child.stderr.on('data', (d: string) => cb(d)),
        exited,
        kill: () => void child.kill(),
      };
    },
    async which(command) {
      const r = spawnSync(isWindows ? 'where' : 'which', [command], { encoding: 'utf8', windowsHide: true });
      return r.status === 0 ? r.stdout.split(/\r?\n/)[0]?.trim() || null : null;
    },
  };
}

const created: string[] = [];
export function tempDir(prefix = 'ge-ed-'): string {
  const d = realpathSync.native(mkdtempSync(nodePath.join(realpathSync.native(tmpdir()), prefix)));
  created.push(d);
  return d;
}

export async function cleanupTempDirs(): Promise<void> {
  await new Promise((r) => setTimeout(r, 100));
  for (const d of created.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // left for the OS
    }
  }
}

let env: Record<string, string> | null = null;
/** Isolated git config (identity, no signing, no autocrlf, no system config, no credential helpers). */
export function gitEnv(): Record<string, string> {
  if (env) return env;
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
      '[core]',
      '\tautocrlf = false',
      '\tfsmonitor = false',
      '',
    ].join('\n'),
  );
  env = { GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: dir, GCM_INTERACTIVE: 'never' };
  return env;
}

export function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    env: { ...process.env, ...gitEnv() },
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).replace(/\n$/, '');
}

export function writeFiles(dir: string, files: Record<string, string | Uint8Array>): void {
  for (const [p, c] of Object.entries(files)) {
    const full = nodePath.join(dir, ...p.split('/'));
    mkdirSync(nodePath.dirname(full), { recursive: true });
    writeFileSync(full, c);
  }
}

export function initRepo(files: Record<string, string | Uint8Array>): string {
  const dir = tempDir();
  git(dir, ['init', '-q', '-b', 'main']);
  writeFiles(dir, files);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'initial']);
  return dir;
}

export async function openCliRepo(dir: string): Promise<CliRepo> {
  const engine = createCliGitEngine({ runner: createRunner(), openFileSystem: async (r) => createNodeFs(r), env: gitEnv(), cwd: tmpdir(), catFileIdleMs: 500 });
  const loc = await engine.discover(dir);
  if (!loc) throw new Error(`not a repository: ${dir}`);
  return engine.open(loc);
}
