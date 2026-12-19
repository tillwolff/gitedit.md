/**
 * Test-only git host for the repo worker's tests: isomorphic-git's `http` plugin answered in-process by
 * `git http-backend` (git's own smart HTTP server) over a folder of bare repositories, at `https://git.test/...`. No
 * socket and no relay (the relay and its TLS client are tested in apps/relay); protocol version 2 and `filter` work as
 * on github.com.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const ENV = {
  GIT_AUTHOR_NAME: 'Maria Keller',
  GIT_AUTHOR_EMAIL: 'maria@example.com',
  GIT_COMMITTER_NAME: 'Maria Keller',
  GIT_COMMITTER_EMAIL: 'maria@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
};

export function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...ENV, ...env }, encoding: 'utf8' }).trim();
}

export interface GitRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
}

export interface TestGitHost {
  readonly root: string;
  /** `https://git.test/<name>`. */
  url(name: string): string;
  /** Requests answered so far (`GET info/refs`, `POST git-upload-pack`). */
  readonly log: string[];
  /** Fails every request with this status while set (a host that is down or asks for a sign-in). */
  failWith: number | null;
  /**
   * Private repositories: requests below `<name>` without this `Authorization` get 401 (none sent) or 403 (another one),
   * as github.com answers.
   */
  readonly privateRepos: Map<string, string>;
  /** The `Authorization` header of every request, in order (`null`: none). */
  readonly authLog: (string | null)[];
  request(req: GitRequest): Promise<{
    url: string;
    method?: string;
    statusCode: number;
    statusMessage: string;
    headers: Record<string, string>;
    body: AsyncIterableIterator<Uint8Array>;
  }>;
  /** A bare repository `<name>` from `commits` (each a set of files to write, then committed in order). */
  addRepo(name: string, commits: readonly Record<string, string>[]): string;
  dispose(): void;
}

async function collect(body: GitRequest['body']): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  if (body) for await (const p of body as AsyncIterable<Uint8Array>) parts.push(p);
  return Buffer.concat(parts);
}

export function createTestGitHost(): TestGitHost {
  const root = mkdtempSync(join(tmpdir(), 'ge-web-git-'));
  const host: TestGitHost = {
    root,
    url: (name) => `https://git.test/${name}`,
    log: [],
    failWith: null,
    privateRepos: new Map(),
    authLog: [],
    async request(req) {
      const u = new URL(req.url);
      const method = req.method ?? 'GET';
      host.log.push(`${method} ${u.pathname.split('/').pop()}`);
      const auth = Object.entries(req.headers ?? {}).find(([k]) => k.toLowerCase() === 'authorization')?.[1] ?? null;
      host.authLog.push(auth);
      const needs = [...host.privateRepos].find(([name]) => u.pathname.startsWith(`/${name}/`))?.[1];
      const status = host.failWith ?? (needs !== undefined && auth !== needs ? (auth === null ? 401 : 403) : null);
      if (status !== null) {
        return { url: req.url, method, statusCode: status, statusMessage: 'Refused', headers: {}, body: (async function* () {})() };
      }
      const body = await collect(req.body);
      const headers = Object.fromEntries(Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      const child = spawn('git', ['http-backend'], {
        env: {
          ...process.env,
          ...ENV,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          REQUEST_METHOD: method,
          PATH_INFO: decodeURIComponent(u.pathname),
          QUERY_STRING: u.search.slice(1),
          CONTENT_TYPE: headers['content-type'] ?? '',
          CONTENT_LENGTH: String(body.length),
          ...(headers['git-protocol'] ? { GIT_PROTOCOL: headers['git-protocol'] } : {}),
          REMOTE_ADDR: '127.0.0.1',
        },
      });
      const out: Buffer[] = [];
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stdin.on('error', () => {});
      child.stdin.end(body);
      await new Promise<void>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', () => resolve());
      });
      const raw = Buffer.concat(out);
      const crlf = raw.indexOf('\r\n\r\n');
      const end = crlf >= 0 ? crlf : raw.indexOf('\n\n');
      const sep = crlf >= 0 ? 4 : 2;
      let statusCode = 200;
      const resHeaders: Record<string, string> = {};
      for (const line of raw.subarray(0, end).toString('latin1').split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i < 0) continue;
        const k = line.slice(0, i).trim().toLowerCase();
        const v = line.slice(i + 1).trim();
        if (k === 'status') statusCode = Number(v.slice(0, 3));
        else resHeaders[k] = v;
      }
      const resBody = new Uint8Array(raw.subarray(end + sep));
      return {
        url: req.url,
        method,
        statusCode,
        statusMessage: statusCode === 200 ? 'OK' : 'Error',
        headers: resHeaders,
        body: (async function* () {
          yield resBody;
        })(),
      };
    },
    addRepo(name, commits) {
      const work = join(root, `${name}.work`);
      git(root, ['init', '-q', '-b', 'main', work]);
      commits.forEach((files, i) => {
        for (const [path, text] of Object.entries(files)) {
          mkdirSync(dirname(join(work, path)), { recursive: true });
          writeFileSync(join(work, path), text);
        }
        const date = `2026-12-0${i + 1}T10:00:00Z`;
        git(work, ['add', '-A']);
        git(work, ['commit', '-q', '-m', `Change ${i + 1}`], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
      });
      const bare = join(root, name);
      git(root, ['clone', '-q', '--bare', work, bare]);
      git(bare, ['config', 'uploadpack.allowFilter', 'true']);
      rmSync(work, { recursive: true, force: true });
      return bare;
    },
    dispose() {
      rmSync(root, { recursive: true, force: true });
    },
  };
  return host;
}
