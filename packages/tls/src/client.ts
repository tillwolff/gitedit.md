import { GitEditError } from '@gitedit/platform';

import { readAll, sendRequest, type HttpResponse } from './http1';
import { connectTls, type TlsConnectOptions, type TlsInfo } from './tls-stream';

/**
 * HTTP over the relay with TLS in the browser (D-60): what the web app's repo worker uses for git's smart HTTP
 * (isomorphic-git's `http` plugin, {@link GitHttpClient}) and for the sign-in requests to github.com that browsers
 * cannot make directly ({@link RelayHttp.fetch}, GitHub's device flow).
 */

export interface RelayHttpOptions extends Omit<TlsConnectOptions, 'host' | 'port'> {
  /** Hosts this client may talk to; must match the relay's allow-list (default: any, the relay decides). */
  readonly allowedHosts?: readonly string[];
  /** `User-Agent` for every request (GitHub requires one). */
  readonly userAgent?: string;
  /** Called with each connection's TLS parameters (the spike reports them). */
  readonly onConnection?: (host: string, info: TlsInfo) => void;
}

export interface RelayRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly signal?: AbortSignal;
  /** Follow redirects (default `true`, GET and HEAD only); `false` returns the 3xx answer itself. */
  readonly followRedirects?: boolean;
}

/** isomorphic-git's `GitHttpRequest` / `GitHttpResponse` (structural, so isomorphic-git stays out of this package). */
export interface GitHttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: AsyncIterableIterator<Uint8Array> | Iterable<Uint8Array>;
  signal?: unknown;
}

export interface GitHttpResponse {
  url: string;
  method?: string;
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string>;
  body: AsyncIterableIterator<Uint8Array>;
}

export interface GitHttpClient {
  request(request: GitHttpRequest): Promise<GitHttpResponse>;
}

export interface FetchLikeResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface RelayHttp {
  /** One request; follows up to 5 redirects for GET and HEAD within the allowed hosts. */
  request(request: RelayRequest): Promise<HttpResponse & { readonly url: string }>;
  /** A `fetch`-shaped call for small JSON requests (sign-in). */
  fetch(url: string, init?: { method?: string; headers?: Readonly<Record<string, string>>; body?: string; signal?: AbortSignal }): Promise<FetchLikeResponse>;
  /** isomorphic-git's `http` plugin. */
  readonly git: GitHttpClient;
}

const MAX_REDIRECTS = 5;
/** The most of an error answer's body the git client reads (git hosts send a line or a small page). */
const ERROR_BODY_LIMIT = 1024 * 1024;

export function createRelayHttp(options: RelayHttpOptions): RelayHttp {
  const allowed = options.allowedHosts === undefined ? undefined : new Set(options.allowedHosts.map((h) => h.toLowerCase()));

  const checkUrl = (raw: string): URL => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      // Not the address itself: it may hold credentials.
      throw new GitEditError('INVALID_ARGUMENT', 'Not a URL.');
    }
    if (url.protocol !== 'https:')
      throw new GitEditError('UNSUPPORTED', 'GitEdit.md on the web connects to git hosts over HTTPS only.', { details: { url: url.origin } });
    if (url.username !== '' || url.password !== '') throw new GitEditError('INVALID_ARGUMENT', 'Credentials in the URL are not supported.');
    if (allowed !== undefined && !allowed.has(url.hostname.toLowerCase())) {
      throw new GitEditError('UNSUPPORTED', `GitEdit.md on the web cannot connect to ${url.hostname}.`, {
        retryable: false,
        details: { reason: 'host-not-allowed', host: url.hostname },
      });
    }
    return url;
  };

  async function request(req: RelayRequest): Promise<HttpResponse & { readonly url: string }> {
    let url = checkUrl(req.url);
    const method = (req.method ?? 'GET').toUpperCase();
    let requestHeaders: Readonly<Record<string, string>> = req.headers ?? {};
    for (let redirects = 0; ; redirects++) {
      const port = url.port === '' ? 443 : Number(url.port);
      const stream = await connectTls({ ...options, host: url.hostname, port, signal: req.signal });
      options.onConnection?.(url.hostname, stream.info);
      const headers: Record<string, string> = { 'User-Agent': options.userAgent ?? 'GitEdit.md', ...requestHeaders };
      let response: HttpResponse;
      try {
        response = await sendRequest(stream, { method, url, headers, body: req.body });
      } catch (error) {
        stream.close();
        throw error;
      }
      const location = response.headers.location;
      if (
        req.followRedirects !== false &&
        (method === 'GET' || method === 'HEAD') &&
        [301, 302, 303, 307, 308].includes(response.status) &&
        location !== undefined
      ) {
        await drain(response.body);
        if (redirects >= MAX_REDIRECTS) throw new GitEditError('NETWORK', 'Too many redirects.', { retryable: false });
        let target: string;
        try {
          target = new URL(location, url).toString();
        } catch {
          throw new GitEditError('NETWORK', 'The git host sent an invalid redirect.', { retryable: false, details: { reason: 'http-parse' } });
        }
        const next = checkUrl(target);
        // Credentials never follow a redirect to another origin (the token is for the git host that asked for it).
        if (next.origin !== url.origin) requestHeaders = withoutCredentials(requestHeaders);
        url = next;
        continue;
      }
      return { ...response, url: url.toString() };
    }
  }

  return {
    request,
    async fetch(url, init = {}) {
      const response = await request({
        url,
        method: init.method,
        headers: init.headers,
        body: init.body === undefined ? undefined : new TextEncoder().encode(init.body),
        signal: init.signal,
      });
      const bytes = await readAll(response.body, 4 * 1024 * 1024);
      const text = new TextDecoder().decode(bytes);
      return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        headers: response.headers,
        text: () => Promise.resolve(text),
        json: () => Promise.resolve(JSON.parse(text) as unknown),
      };
    },
    git: {
      async request(req) {
        const body = req.body === undefined ? undefined : await readAll(req.body);
        const signal = req.signal instanceof AbortSignal ? req.signal : undefined;
        const response = await request({ url: req.url, method: req.method, headers: req.headers, body, signal });
        // An error answer is read here, so its connection closes even when the caller throws without reading it (F58
        // review: an unread body kept the connection, and a relay slot, open).
        const ok = response.status >= 200 && response.status < 300;
        const errorBody = ok ? undefined : await readUpTo(response.body, ERROR_BODY_LIMIT);
        return {
          url: response.url,
          method: req.method,
          statusCode: response.status,
          statusMessage: response.statusText,
          headers: { ...response.headers },
          body:
            errorBody === undefined
              ? response.body
              : (async function* () {
                  yield errorBody;
                })(),
        };
      },
    },
  };
}

/** Headers that carry a credential, dropped on a redirect to another origin (`private-token`: GitLab's token header). */
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization', 'private-token'];

function withoutCredentials(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !CREDENTIAL_HEADERS.includes(name.toLowerCase())));
}

async function drain(body: AsyncIterable<Uint8Array>): Promise<void> {
  for await (const _ of body) {
    // discard
  }
}

/**
 * The first `limit` bytes of `body`, or what arrived before it failed; stops reading there (which closes a
 * {@link sendRequest} body's connection).
 */
async function readUpTo(body: AsyncIterable<Uint8Array>, limit: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for await (const part of body) {
      const take = part.subarray(0, limit - length);
      parts.push(take);
      length += take.length;
      if (length >= limit) break;
    }
  } catch (error) {
    // A body cut off is still an answer with a status (a 401 must still ask for a sign-in): keep what arrived. The
    // loop's exit closed the connection. A cancellation stays one.
    if (error instanceof GitEditError && error.code === 'CANCELLED') throw error;
  }
  return readAll(parts);
}
