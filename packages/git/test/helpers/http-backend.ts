/**
 * Test-only "plain in-process HTTP transport" for the web git parity spike: an isomorphic-git `HttpClient` that answers
 * every request by running `git http-backend` (git's own smart HTTP server, as CGI) on a folder of bare repositories.
 * No socket and no relay: isomorphic-git speaks the same smart HTTP protocol it would speak to github.com, and the
 * reference git answers it. Push is enabled (`http.receivepack`).
 */
import { spawn } from 'node:child_process';
import type { GitHttpRequest, GitHttpResponse, HttpClient } from 'isomorphic-git';

export interface HttpBackendStats {
  requests: number;
  bytesUp: number;
  bytesDown: number;
  /** `GET info/refs`, `POST git-upload-pack`, … in order. */
  log: string[];
}

export interface HttpBackend extends HttpClient {
  readonly stats: HttpBackendStats;
  /** The URL isomorphic-git should use for a bare repository at `<projectRoot>/<rel>`. */
  url(rel: string): string;
}

const ORIGIN = 'http://git.test';

async function collect(body: GitHttpRequest['body']): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const parts: Uint8Array[] = [];
  for await (const p of body) parts.push(p);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function indexOfHeaderEnd(b: Buffer): { at: number; len: number } {
  const crlf = b.indexOf('\r\n\r\n');
  const lf = b.indexOf('\n\n');
  if (crlf >= 0 && (lf < 0 || crlf <= lf)) return { at: crlf, len: 4 };
  return { at: lf, len: 2 };
}

/** `env` is the isolated git environment of the test (no user or system config). */
export function createHttpBackend(projectRoot: string, env: Record<string, string>): HttpBackend {
  const stats: HttpBackendStats = { requests: 0, bytesUp: 0, bytesDown: 0, log: [] };
  return {
    stats,
    url: (rel) => `${ORIGIN}/${rel}`,
    async request(req: GitHttpRequest): Promise<GitHttpResponse> {
      const u = new URL(req.url);
      const body = await collect(req.body);
      const method = req.method ?? 'GET';
      const headers = Object.fromEntries(Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      stats.requests++;
      stats.bytesUp += body.length;
      stats.log.push(`${method} ${u.pathname.split('/').pop()}${u.search}`);
      const child = spawn('git', ['http-backend'], {
        env: {
          ...process.env,
          ...env,
          GIT_PROJECT_ROOT: projectRoot,
          GIT_HTTP_EXPORT_ALL: '1',
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.receivepack',
          GIT_CONFIG_VALUE_0: 'true',
          REQUEST_METHOD: method,
          PATH_INFO: decodeURIComponent(u.pathname),
          QUERY_STRING: u.search.slice(1),
          CONTENT_TYPE: headers['content-type'] ?? '',
          CONTENT_LENGTH: String(body.length),
          ...(headers['git-protocol'] ? { GIT_PROTOCOL: headers['git-protocol'] } : {}),
          REMOTE_ADDR: '127.0.0.1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => err.push(d));
      child.stdin.on('error', () => {}); // EPIPE when http-backend exits before reading the body: its output says why
      child.stdin.end(body);
      const code = await new Promise<number>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (c) => resolve(c ?? 1));
      });
      const raw = Buffer.concat(out);
      const { at, len } = indexOfHeaderEnd(raw);
      if (at < 0) throw new Error(`git http-backend failed (${code}): ${Buffer.concat(err).toString()}`);
      const resHeaders: Record<string, string> = {};
      let statusCode = 200;
      let statusMessage = 'OK';
      for (const line of raw.subarray(0, at).toString('latin1').split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i < 0) continue;
        const k = line.slice(0, i).trim().toLowerCase();
        const v = line.slice(i + 1).trim();
        if (k === 'status') {
          statusCode = Number(v.slice(0, 3));
          statusMessage = v.slice(4);
        } else resHeaders[k] = v;
      }
      const resBody = new Uint8Array(raw.subarray(at + len));
      stats.bytesDown += resBody.length;
      return {
        url: req.url,
        method,
        statusCode,
        statusMessage,
        headers: resHeaders,
        body: (async function* () {
          yield resBody;
        })(),
      };
    },
  };
}
