/**
 * Test-only Node ports: a FileSystem over node:fs and a GitPort over the git CLI (ls-files -s, status porcelain v2,
 * one cat-file --batch stream, log), plus a ProcessRunner for `createCliGitEngine` when it exists. The workspace
 * package itself never imports node:*; these live in tests only.
 */
import { execFile, spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { GitEditError, type DirEntry, type FileStat, type FileSystem, type ProcessRunner, type RelPath } from '@gitedit/platform';
import type { CommitInfo, FileChange, FileState, GitCapabilities, LogOptions, StatusEntry } from '@gitedit/git';
import type { GitPort } from '../src/index';

const run = promisify(execFile);

function abs(root: string, p: RelPath): string {
  return p === '' ? root : path.join(root, ...p.split('/'));
}

function mapErr(err: unknown, p: RelPath): never {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') throw new GitEditError('NOT_FOUND', `"${p}" does not exist.`, { details: { path: p } });
  throw new GitEditError('IO_ERROR', String(err), { cause: err });
}

export function createNodeFileSystem(root: string): FileSystem {
  const stat = async (p: RelPath): Promise<FileStat | null> => {
    try {
      const s = await fsp.stat(abs(root, p));
      return { path: p, kind: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other', size: s.size, mtimeMs: Math.floor(s.mtimeMs) };
    } catch {
      return null;
    }
  };
  const fs: FileSystem = {
    caps: {
      caseSensitive: process.platform === 'linux',
      unicodeNormalizing: process.platform === 'darwin',
      symlinks: true,
      execBit: process.platform !== 'win32',
      dirRename: 'atomic',
      watch: 'native',
      trash: false,
    },
    stat,
    statMany: (ps) => Promise.all(ps.map(stat)),
    async readFile(p) {
      try {
        return new Uint8Array(await fsp.readFile(abs(root, p)));
      } catch (err) {
        return mapErr(err, p);
      }
    },
    async readMany(ps, o) {
      const out = new Map<RelPath, Uint8Array>();
      const max = o?.maxBytes;
      for (let i = 0; i < ps.length; i += 64) {
        await Promise.all(
          ps.slice(i, i + 64).map(async (p) => {
            try {
              if (max === undefined) out.set(p, new Uint8Array(await fsp.readFile(abs(root, p))));
              else {
                const fh = await fsp.open(abs(root, p), 'r');
                try {
                  const buf = Buffer.allocUnsafe(max);
                  const { bytesRead } = await fh.read(buf, 0, max, 0);
                  out.set(p, new Uint8Array(buf.subarray(0, bytesRead)));
                } finally {
                  await fh.close();
                }
              }
            } catch {
              // missing files are omitted
            }
          }),
        );
      }
      return out;
    },
    async writeFile(p, d, o) {
      const a = abs(root, p);
      if (o?.ifMtime !== undefined) {
        const cur = await stat(p);
        if (o.ifMtime === null ? cur !== null : cur?.mtimeMs !== o.ifMtime) throw new GitEditError('CONFLICT', `"${p}" changed on disk.`);
      }
      if (o?.mkdirp) await fsp.mkdir(path.dirname(a), { recursive: true });
      const tmp = `${a}.gitedit-tmp`;
      await fsp.writeFile(tmp, d);
      await fsp.rename(tmp, a);
      return (await stat(p))!;
    },
    async readDir(p) {
      try {
        const ents = await fsp.readdir(abs(root, p), { withFileTypes: true });
        return ents
          .map((e): DirEntry => ({ name: e.name, kind: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other' }))
          .sort((a, b) => (a.name < b.name ? -1 : 1));
      } catch (err) {
        return mapErr(err, p);
      }
    },
    async *walk(p, o) {
      for (const e of await fs.readDir(p)) {
        const child = p ? `${p}/${e.name}` : e.name;
        if (o?.ignore?.(child, e.kind)) continue;
        if (e.kind === 'dir') {
          if (o?.includeDirs) yield child;
          yield* fs.walk(child, o);
        } else yield child;
      }
    },
    async mkdir(p, o) {
      await fsp.mkdir(abs(root, p), { recursive: o?.recursive ?? false });
    },
    async rename(from, to) {
      await fsp.rename(abs(root, from), abs(root, to));
    },
    async remove(p, o) {
      await fsp.rm(abs(root, p), { recursive: o?.recursive ?? false, force: false });
    },
    async trueCase(p) {
      return (await stat(p)) ? p : null;
    },
  };
  return fs;
}

// --- git CLI port -----------------------------------------------------------------------------------------------

const BASE = ['-c', 'core.quotePath=false', '-c', 'color.ui=never'];

async function git(root: string, args: readonly string[]): Promise<Buffer> {
  const r = await run('git', ['-C', root, ...BASE, ...args], {
    encoding: 'buffer',
    maxBuffer: 1 << 28,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LANGUAGE: 'C' },
  });
  return r.stdout;
}

const STATE: Record<string, FileState> = {
  '.': 'unmodified',
  M: 'modified',
  T: 'type-changed',
  A: 'added',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  U: 'unmerged',
};

export function parseStatusZ(out: string): StatusEntry[] {
  const fields = out.split('\0');
  const entries: StatusEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    if (!f) continue;
    const t = f[0];
    if (t === '1') {
      const parts = f.split(' ');
      const xy = parts[1]!;
      entries.push({
        path: parts.slice(8).join(' ').normalize('NFC'),
        kind: 'tracked',
        index: STATE[xy[0]!]!,
        worktree: STATE[xy[1]!]!,
        headOid: parts[6]!,
        indexOid: parts[7]!,
      });
    } else if (t === '2') {
      const parts = f.split(' ');
      const xy = parts[1]!;
      const orig = fields[++i]!;
      entries.push({
        path: parts.slice(9).join(' ').normalize('NFC'),
        origPath: orig.normalize('NFC'),
        kind: 'tracked',
        index: STATE[xy[0]!]!,
        worktree: STATE[xy[1]!]!,
        score: Number(parts[8]!.slice(1)),
        headOid: parts[6]!,
        indexOid: parts[7]!,
      });
    } else if (t === 'u') {
      const parts = f.split(' ');
      entries.push({ path: parts.slice(10).join(' ').normalize('NFC'), kind: 'unmerged', index: 'unmerged', worktree: 'unmerged' });
    } else if (t === '?') entries.push({ path: f.slice(2).normalize('NFC'), kind: 'untracked', index: 'unmodified', worktree: 'unmodified' });
    else if (t === '!') entries.push({ path: f.slice(2).normalize('NFC'), kind: 'ignored', index: 'unmodified', worktree: 'unmodified' });
  }
  return entries;
}

export interface CliGitPort extends GitPort {
  readonly calls: { status: number; indexEntries: number; readBlobs: number; blobs: number };
}

export function createCliGitPort(root: string): CliGitPort {
  const calls = { status: 0, indexEntries: 0, readBlobs: 0, blobs: 0 };
  const port: CliGitPort = {
    calls,
    caps: {
      engine: 'git-cli',
      version: 'test',
      objectFormats: ['sha1'],
      transports: ['file'],
      hooks: true,
      credentialHelpers: false,
      signing: { gpg: false, ssh: false, x509: false, providerVerified: false },
      attributes: 'full',
      lfs: 'none',
      partialClone: false,
      sparseCones: false,
      lazyHistory: false,
      rebase: 'native',
      blame: 'local',
      renames: 'git',
      externalWriters: true,
    } as GitCapabilities,
    async status(o) {
      calls.status++;
      const out = await git(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all', ...(o?.pathspec?.length ? ['--', ...o.pathspec] : [])]);
      return parseStatusZ(out.toString('utf8'));
    },
    async snapshot() {
      throw new GitEditError('NOT_IMPLEMENTED', 'test port');
    },
    onDidChange() {
      return { dispose() {} };
    },
    async *indexEntries(prefix) {
      calls.indexEntries++;
      const out = (await git(root, ['ls-files', '-s', '-z', ...(prefix ? ['--', prefix] : [])])).toString('utf8');
      for (const rec of out.split('\0')) {
        if (!rec) continue;
        const tab = rec.indexOf('\t');
        const [mode, oid, stage] = rec.slice(0, tab).split(' ');
        yield { path: rec.slice(tab + 1).normalize('NFC'), oid: oid!, mode: mode!, stage: Number(stage) as 0 | 1 | 2 | 3 };
      }
    },
    async readBlob(rev, p) {
      const spec = rev === ':' ? `:${p}` : `${rev}:${p}`;
      const bytes = await git(root, ['cat-file', 'blob', spec]).catch(() => {
        throw new GitEditError('NOT_FOUND', `${spec} not found`);
      });
      const oid = (await git(root, ['rev-parse', spec])).toString('utf8').trim();
      return { oid, bytes: new Uint8Array(bytes) };
    },
    async *readBlobs(oids) {
      calls.readBlobs++;
      if (!oids.length) return;
      const child = spawn('git', ['-C', root, 'cat-file', '--batch'], { stdio: ['pipe', 'pipe', 'ignore'] });
      const queue: [string, Uint8Array][] = [];
      let done = false;
      let wake: (() => void) | null = null;
      let buf: Buffer = Buffer.alloc(0);
      child.stdout.on('data', (chunk: Buffer) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        for (;;) {
          const nl = buf.indexOf(10);
          if (nl < 0) break;
          const header = buf.subarray(0, nl).toString('utf8').split(' ');
          if (header[1] === 'missing') {
            buf = buf.subarray(nl + 1);
            continue;
          }
          const size = Number(header[2]);
          if (buf.length < nl + 1 + size + 1) break;
          queue.push([header[0]!, new Uint8Array(buf.subarray(nl + 1, nl + 1 + size))]);
          buf = buf.subarray(nl + 1 + size + 1);
        }
        wake?.();
      });
      child.on('close', () => {
        done = true;
        wake?.();
      });
      child.stdin.end(`${oids.join('\n')}\n`);
      for (;;) {
        while (queue.length) {
          calls.blobs++;
          yield queue.shift()!;
        }
        if (done) break;
        await new Promise<void>((r) => (wake = r));
        wake = null;
      }
    },
    async recordMoves() {},
    async move(from, to) {
      await git(root, ['mv', '--', from, to]);
    },
    async *log(o: LogOptions) {
      const args = [
        'log',
        '-z',
        '--format=%x1e%H%x00%P%x00%an%x00%ae%x00%aI%x00%s',
        ...(o.nameStatus ? ['--name-status'] : []),
        ...(o.limit ? [`-n${o.limit}`] : []),
        '--',
        ...(o.paths ?? []),
      ];
      const out = (await git(root, args)).toString('utf8');
      for (const rec of out.split('\x1e')) {
        if (!rec.trim()) continue;
        const f = rec.split('\0');
        const [oid, parents, an, ae, date, subject] = f;
        const changes: FileChange[] = [];
        const rest = f
          .slice(6)
          .map((s) => s.replace(/^\n/, ''))
          .filter(Boolean);
        for (let i = 0; i < rest.length; i++) {
          const st = rest[i]!;
          if (st.startsWith('R') || st.startsWith('C')) {
            changes.push({ status: st[0] as 'R', oldPath: rest[i + 1]!, path: rest[i + 2]! });
            i += 2;
          } else {
            changes.push({ status: st[0] as 'M', path: rest[i + 1]! });
            i += 1;
          }
        }
        const info: CommitInfo = {
          oid: oid!,
          parents: parents ? parents.split(' ') : [],
          subject: subject ?? '',
          body: '',
          author: { name: an!, email: ae!, date: date! },
          committer: { name: an!, email: ae!, date: date! },
          ...(o.nameStatus ? { changes } : {}),
        };
        yield info;
      }
    },
  };
  return port;
}

/** A ProcessRunner over child_process (for trying `createCliGitEngine` from @gitedit/git). */
export function createNodeProcessRunner(): ProcessRunner {
  return {
    async run(command, args, o) {
      const t0 = performance.now();
      return new Promise((resolve, reject) => {
        const child = spawn(command, args as string[], {
          cwd: o.cwd,
          env: { ...process.env, ...(o.env as Record<string, string>) },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const out: Buffer[] = [];
        let err = '';
        child.stdout.on('data', (c: Buffer) => out.push(c));
        child.stderr.on('data', (c: Buffer) => (err += c.toString('utf8')));
        child.on('error', reject);
        child.on('close', (code, signal) =>
          resolve({
            exitCode: code ?? -1,
            signal: signal ?? null,
            stdout: new Uint8Array(Buffer.concat(out)),
            stderr: err,
            durationMs: performance.now() - t0,
          }),
        );
        if (o.stdin !== undefined) child.stdin.end(o.stdin);
        else child.stdin.end();
      });
    },
    spawn(command, args, o) {
      const child = spawn(command, args as string[], {
        cwd: o.cwd,
        env: { ...process.env, ...(o.env as Record<string, string>) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      return {
        pid: child.pid,
        write: (d) => void child.stdin.write(d),
        endInput: () => void child.stdin.end(),
        onStdout: (cb) => void child.stdout.on('data', (c: Buffer) => cb(new Uint8Array(c))),
        onStderr: (cb) => void child.stderr.on('data', (c: Buffer) => cb(c.toString('utf8'))),
        exited: new Promise((r) => child.on('close', (code, signal) => r({ exitCode: code ?? -1, signal: signal ?? null }))),
        kill: () => void child.kill(),
      };
    },
    async which(command) {
      return command;
    },
  };
}
