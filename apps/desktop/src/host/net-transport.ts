import { GitEditError } from '@gitedit/platform';
import { LinkRequestError, withDeadline, type LinkTransport } from './checks-host';

/**
 * The external link transport over Electron's `net` module in the host utilityProcess (Chromium's network stack: the
 * system proxy and certificate store apply). `net.fetch` cannot be used for this: with `redirect: 'manual'` it
 * rejects ("Redirect was cancelled") instead of returning the 3xx answer, so the checker could not see where a link
 * moved. `net.request` with `redirect: 'manual'` reports the redirect (`redirect` event: status and target) and is
 * aborted there. No cookies or credentials are sent (`credentials: 'omit'`), nothing is cached. Names are resolved
 * with `net.resolveHost` (Chromium's resolver and host cache, the ones `net.request` connects with) so the checker
 * can refuse private addresses before the request.
 *
 * Structural types only (no `electron` import), so this module stays testable in Node.
 */
export interface NetLike {
  request(o: {
    readonly url: string;
    readonly method: string;
    readonly redirect: 'manual';
    readonly credentials: 'omit';
    readonly cache: 'no-store';
    readonly headers: Record<string, string>;
  }): NetRequestLike;
  isOnline?(): boolean;
  /** Electron's `net.resolveHost` (in the utilityProcess too). */
  resolveHost?(host: string): Promise<{ readonly endpoints: readonly { readonly address: string }[] }>;
}

export interface NetRequestLike {
  on(event: 'redirect', listener: (statusCode: number, method: string, redirectUrl: string, headers: Record<string, string[]>) => void): unknown;
  on(event: 'response', listener: (response: NetResponseLike) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  abort(): void;
  end(): void;
}

interface NetResponseLike {
  readonly statusCode: number;
  readonly headers: Record<string, string | string[]>;
  on(event: 'data' | 'end' | 'error' | 'aborted', listener: (...args: unknown[]) => void): unknown;
}

export function createNetTransport(net: NetLike): LinkTransport {
  return {
    request(url, o) {
      return new Promise((resolve, reject) => {
        if (o.signal.aborted) {
          reject(new GitEditError('CANCELLED', 'The link check was cancelled.'));
          return;
        }
        let settled = false;
        const req = net.request({ url, method: o.method, redirect: 'manual', credentials: 'omit', cache: 'no-store', headers: { ...o.headers } });
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          o.signal.removeEventListener('abort', onAbort);
          fn();
          // The answer is known; never download the body or follow the redirect.
          try {
            req.abort();
          } catch {
            // already finished
          }
        };
        const onAbort = () => finish(() => reject(new GitEditError('CANCELLED', 'The link check was cancelled.')));
        const timer = setTimeout(() => finish(() => reject(new LinkRequestError('timeout', `No answer within ${o.timeoutMs} ms.`))), o.timeoutMs);
        o.signal.addEventListener('abort', onAbort, { once: true });
        req.on('redirect', (statusCode, _method, redirectUrl) => finish(() => resolve({ status: statusCode, location: redirectUrl })));
        req.on('response', (res) => {
          res.on('error', () => {});
          res.on('data', () => {});
          finish(() => resolve({ status: res.statusCode, location: headerValue(res.headers['location']) }));
        });
        req.on('error', (err) => finish(() => reject(classifyNetError(err))));
        try {
          req.end();
        } catch (err) {
          finish(() => reject(classifyNetError(err instanceof Error ? err : new Error(String(err)))));
        }
      });
    },
    ...(net.isOnline ? { isOnline: () => net.isOnline!() } : {}),
    ...(net.resolveHost
      ? {
          async resolve(hostname: string, o: { readonly timeoutMs: number; readonly signal: AbortSignal }) {
            const answer = await withDeadline(
              net.resolveHost!(hostname).catch((err: unknown) => {
                throw classifyNetError(err instanceof Error ? err : new Error(String(err)));
              }),
              o.timeoutMs,
              o.signal,
            );
            return answer.endpoints.map((e) => e.address);
          },
        }
      : {}),
  };
}

/** Chromium net errors (`net::ERR_…`) → why the link could not be reached. Offline is never "the host does not exist". */
export function classifyNetError(err: Error): LinkRequestError {
  const m = err.message;
  if (/ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/.test(m)) return new LinkRequestError('dns', m);
  if (/ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT/.test(m)) return new LinkRequestError('timeout', m);
  return new LinkRequestError('network', m);
}

/** The first value of a response header of Electron's `net` (`null`: not sent). */
export function headerValue(v: string | string[] | undefined): string | null {
  if (v === undefined) return null;
  return Array.isArray(v) ? (v[0] ?? null) : v;
}
