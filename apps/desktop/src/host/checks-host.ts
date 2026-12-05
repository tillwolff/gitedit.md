import { createHash, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { domainToASCII } from 'node:url';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import { DICTIONARY_CATALOGUE, type DictionaryFile, type DictionaryInfo } from '@gitedit/spell/catalogue';
import type { DictionaryState, ExternalLinkCheck, HostEvents } from '@gitedit/platform-electron';
import { addressLiteral, isLocalhostName, isPublicAddress } from './link-address';

/**
 * The host side of Checks (D-33): dictionary downloads (FR-CHECK-13) and the opt-in external link check
 * (FR-CHECK-11, FR-LINK-04). Thin I/O with its own policing, because host requests do not pass the renderer
 * session's network filter:
 *
 * - **Dictionaries** come only from the pinned catalogue of `@gitedit/spell/catalogue` (URL, byte size, SHA-256 per
 *   file). Both files are downloaded and verified before anything is written; then they are written atomically
 *   (temp file + rename) into `<userData>/dictionaries/<lang>/`, and `meta.json` (package, version, hashes) last, so
 *   a crash never leaves a dictionary that looks installed. Reads verify size and SHA-256 again (~3 ms per MB), so
 *   a damaged or tampered file is never used: it reads as not installed.
 * - **External links**: http(s) only, two requests per host at a time and at least 250 ms between request starts
 *   per host, `HEAD` first and `GET` when the server refuses `HEAD`, redirects followed by hand (permanent ones are
 *   reported), no cookies or credentials, a timeout per request, results cached in app data. Public internet
 *   addresses only: before every request (the link and each redirect target) the destination is checked, so a
 *   repository cannot make the host contact this computer, the local network or a cloud metadata service
 *   (`link-address.ts`), and a redirect into an ignored domain is not followed. Address literals and `localhost`
 *   names are judged as written; other names are resolved first (with the transport's resolver) and refused when any
 *   of their addresses is not public. Such links come back as `error` with `notChecked`, are never cached and never
 *   carry the target. A name that cannot be resolved here is left to the request (a proxy may resolve it). Not
 *   caught: a name that resolves to a public address for the check and to a private one for the request (DNS
 *   rebinding), because Chromium's `net.request` does not expose the address it connects to.
 */

/** One HTTP request that never follows redirects (the link checker follows them itself). */
export interface LinkTransport {
  /**
   * Resolves with the status and the raw `Location` header. Rejects with a {@link LinkRequestError} (`dns`,
   * `timeout`, `network`) or `CANCELLED` when `signal` aborts.
   */
  request(
    url: string,
    o: { readonly method: 'HEAD' | 'GET'; readonly timeoutMs: number; readonly signal: AbortSignal; readonly headers: Readonly<Record<string, string>> },
  ): Promise<{ readonly status: number; readonly location: string | null }>;
  /** `false` when the machine is certainly offline (Electron `net.isOnline()`); then no request is made. */
  isOnline?(): boolean;
  /**
   * Every address `hostname` resolves to, with the resolver `request` connects with (Electron: Chromium's, which
   * shares its host cache with the request), so the checker can refuse names of this computer or the private network
   * before any request. Rejects like `request`. Absent: Node's `dns.lookup` (what Node's `fetch` connects with).
   */
  resolve?(hostname: string, o: { readonly timeoutMs: number; readonly signal: AbortSignal }): Promise<readonly string[]>;
}

/** Why a link request failed without an HTTP answer. */
export class LinkRequestError extends Error {
  constructor(
    readonly kind: 'dns' | 'timeout' | 'network',
    message: string,
  ) {
    super(message);
    this.name = 'LinkRequestError';
  }
}

export type ChecksProgress = (p: Omit<HostEvents['task-progress'], 'taskId'>) => void;

export interface ChecksHostOptions {
  /** `<userData>/dictionaries`. */
  readonly dir: string;
  /** Downloads (Electron `net.fetch` in the utilityProcess: system proxy; Node `fetch` in tests). */
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly links: LinkTransport;
  /** App data for the link result cache (`checks/external-links`). */
  readonly appData: { get<T>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void> };
  /** The pinned catalogue (tests may pass their own entries). */
  readonly catalogue?: readonly DictionaryInfo[];
  /** Wall clock in ms (cache ages). */
  readonly now?: () => number;
  readonly log?: (message: string, err?: unknown) => void;
  /** Per-file download timeout. Default 5 minutes. */
  readonly downloadTimeoutMs?: number;
  /** Requests per host at a time. Default 2. */
  readonly perHost?: number;
  /** Minimum time between two request starts to one host. Default 250 ms. */
  readonly hostSpacingMs?: number;
  /** URLs checked at a time across hosts. Default 8. */
  readonly concurrency?: number;
  /** Redirects followed per URL. Default 5. */
  readonly maxRedirects?: number;
  /**
   * Tests only: let the link check reach destinations that are not public addresses (the local test server). `true`:
   * all of them; a list: exactly these origins (`http://127.0.0.1:4100`). The app sets it only in unpackaged builds
   * when the e2e tests ask for it (`TEST_LINK_ORIGINS_ENV`).
   */
  readonly allowPrivateAddresses?: boolean | readonly string[];
}

export interface ChecksHost {
  dictionaryList(): Promise<DictionaryState[]>;
  dictionaryInstall(lang: string, signal: AbortSignal, progress: ChecksProgress): Promise<void>;
  dictionaryRemove(lang: string): Promise<void>;
  dictionaryRead(lang: string): Promise<{ aff: Uint8Array; dic: Uint8Array }>;
  checkExternalLinks(
    urls: readonly string[],
    o: { readonly ignoreDomains: readonly string[]; readonly timeoutSeconds: number; readonly cacheHours: number },
    signal: AbortSignal,
    progress: ChecksProgress,
  ): Promise<ExternalLinkCheck[]>;
}

/** App data key of the external link result cache. */
export const LINK_CACHE_KEY = 'checks/external-links';
/** Cached link results older than this are dropped when the cache is written. */
const LINK_CACHE_MAX_AGE_MS = 30 * 24 * 3600_000;
const LINK_CACHE_MAX_ENTRIES = 5000;
/** Status codes that make the checker retry a `HEAD` as `GET` (servers that do not implement or allow `HEAD`). */
const HEAD_REFUSED = new Set([403, 405, 501]);
const LINK_HEADERS: Readonly<Record<string, string>> = {
  'User-Agent': 'Mozilla/5.0 (compatible; GitEdit.md link check)',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

interface Meta {
  readonly lang: string;
  readonly package: string;
  readonly version: string;
  readonly aff: { readonly bytes: number; readonly sha256: string };
  readonly dic: { readonly bytes: number; readonly sha256: string };
  readonly installedAt: string;
}

export function createChecksHost(o: ChecksHostOptions): ChecksHost {
  const catalogue = o.catalogue ?? DICTIONARY_CATALOGUE;
  const now = o.now ?? (() => Date.now());
  const log = o.log ?? (() => {});
  const installs = new Map<string, Promise<void>>();

  const entry = (lang: string): DictionaryInfo => {
    const info = catalogue.find((d) => d.lang === lang);
    if (!info) throw new GitEditError('INVALID_ARGUMENT', `"${lang}" is not a language of the dictionary catalogue.`, { details: { lang } });
    return info;
  };
  const paths = (lang: string) => {
    const dir = join(o.dir, lang);
    return { dir, aff: join(dir, 'index.aff'), dic: join(dir, 'index.dic'), meta: join(dir, 'meta.json') };
  };

  /** Installed = `meta.json` matches the current catalogue entry and both files have the pinned size (no hashing). */
  const installed = async (info: DictionaryInfo): Promise<boolean> => {
    const p = paths(info.lang);
    let meta: Partial<Meta>;
    try {
      meta = JSON.parse(await readFile(p.meta, 'utf8')) as Partial<Meta>;
    } catch {
      return false;
    }
    if (meta.version !== info.version || meta.aff?.sha256 !== info.aff.sha256 || meta.dic?.sha256 !== info.dic.sha256) return false;
    const [a, d] = await Promise.all([stat(p.aff).catch(() => null), stat(p.dic).catch(() => null)]);
    return a?.size === info.aff.bytes && d?.size === info.dic.bytes;
  };

  const download = async (info: DictionaryInfo, file: DictionaryFile, signal: AbortSignal, onBytes: (n: number) => void): Promise<Uint8Array> => {
    const timeout = AbortSignal.timeout(o.downloadTimeoutMs ?? 5 * 60_000);
    const both = AbortSignal.any([signal, timeout]);
    const fail = (reason: string, cause?: unknown) =>
      new GitEditError('NETWORK', `The ${info.name} dictionary could not be downloaded (${reason}). Check the connection and try again.`, {
        retryable: true,
        details: { lang: info.lang, url: file.url },
        ...(cause !== undefined ? { cause } : {}),
      });
    const stopped = (err: unknown) => {
      if (signal.aborted) return new GitEditError('CANCELLED', 'The download was cancelled.', { cause: err });
      if (timeout.aborted) return fail('it took too long', err);
      return isGitEditError(err) ? err : fail(err instanceof Error ? err.message : String(err), err);
    };
    let res: Response;
    try {
      res = await o.fetch(file.url, { method: 'GET', redirect: 'follow', credentials: 'omit', signal: both });
    } catch (err) {
      throw stopped(err);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw fail(`HTTP ${res.status}`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > file.bytes) {
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(value);
          onBytes(value.byteLength);
        }
      } else {
        const all = new Uint8Array(await res.arrayBuffer());
        size = all.byteLength;
        chunks.push(all);
        onBytes(all.byteLength);
      }
    } catch (err) {
      throw stopped(err);
    }
    const mismatch = (what: string) =>
      new GitEditError('CONFLICT', `The downloaded ${info.name} dictionary did not match its pinned ${what}, so it was not installed.`, {
        details: { lang: info.lang, url: file.url },
      });
    if (size !== file.bytes) throw mismatch('size');
    const bytes = concat(chunks, size);
    if (sha256(bytes) !== file.sha256) throw mismatch('checksum');
    return bytes;
  };

  const install = async (info: DictionaryInfo, signal: AbortSignal, progress: ChecksProgress) => {
    const total = info.aff.bytes + info.dic.bytes;
    let done = 0;
    let last = 0;
    const report = (force = false) => {
      const t = now();
      if (!force && t - last < 100) return;
      last = t;
      progress({ phase: 'download', message: `Downloading ${info.name}`, completed: done, total, fraction: total ? Math.min(1, done / total) : 1 });
    };
    report(true);
    const aff = await download(info, info.aff, signal, (n) => ((done += n), report()));
    const dic = await download(info, info.dic, signal, (n) => ((done += n), report()));
    if (signal.aborted) throw new GitEditError('CANCELLED', 'The download was cancelled.');
    const p = paths(info.lang);
    const meta: Meta = {
      lang: info.lang,
      package: info.package,
      version: info.version,
      aff: { bytes: info.aff.bytes, sha256: info.aff.sha256 },
      dic: { bytes: info.dic.bytes, sha256: info.dic.sha256 },
      installedAt: new Date(now()).toISOString(),
    };
    try {
      await mkdir(p.dir, { recursive: true });
      // meta.json goes first and comes back last: in between the language reads as not installed.
      await rm(p.meta, { force: true });
      await writeAtomic(p.aff, aff);
      await writeAtomic(p.dic, dic);
      await writeAtomic(p.meta, new TextEncoder().encode(`${JSON.stringify(meta, null, 2)}\n`));
    } catch (err) {
      throw new GitEditError('IO_ERROR', `The ${info.name} dictionary could not be saved: ${err instanceof Error ? err.message : String(err)}`, {
        details: { lang: info.lang },
        cause: err,
      });
    }
    report(true);
  };

  // --- link cache ----------------------------------------------------------------------------------------------------
  let cache: Map<string, ExternalLinkCheck> | null = null;
  let saving: Promise<void> = Promise.resolve();
  const loadCache = async (): Promise<Map<string, ExternalLinkCheck>> => {
    if (cache) return cache;
    const out = new Map<string, ExternalLinkCheck>();
    try {
      const raw = await o.appData.get<{ entries?: Record<string, unknown> }>(LINK_CACHE_KEY);
      for (const [url, v] of Object.entries(raw?.entries ?? {})) {
        const r = sanitizeResult(url, v);
        if (r) out.set(url, r);
      }
    } catch (err) {
      log('the external link cache could not be read; starting empty', err);
    }
    cache ??= out;
    return cache;
  };
  const saveCache = () => {
    saving = saving.then(async () => {
      const c = cache;
      if (!c) return;
      const t = now();
      const keep = [...c.entries()]
        .filter(([, r]) => t - Date.parse(r.checkedAt) < LINK_CACHE_MAX_AGE_MS)
        .sort((a, b) => Date.parse(b[1].checkedAt) - Date.parse(a[1].checkedAt))
        .slice(0, LINK_CACHE_MAX_ENTRIES);
      if (keep.length !== c.size) {
        c.clear();
        for (const [k, v] of keep) c.set(k, v);
      }
      try {
        await o.appData.set(LINK_CACHE_KEY, { version: 1, entries: Object.fromEntries(keep) });
      } catch (err) {
        log('the external link cache could not be written', err);
      }
    });
    return saving;
  };

  // --- link checking -------------------------------------------------------------------------------------------------
  const allowPrivate = o.allowPrivateAddresses ?? false;
  const privateAllowed = (u: URL) => allowPrivate === true || (Array.isArray(allowPrivate) && allowPrivate.includes(u.origin));
  /** A destination refused without asking DNS: an address literal that is not public, or a `localhost` name. */
  const refusedAsWritten = (u: URL): boolean => {
    if (privateAllowed(u)) return false;
    const address = addressLiteral(u.hostname);
    if (address !== null) return !isPublicAddress(address);
    return isLocalhostName(u.hostname) || matchKey(u.hostname) === '';
  };
  const resolveAddresses = o.links.resolve ? o.links.resolve.bind(o.links) : lookupAddresses;

  const checkLinks: ChecksHost['checkExternalLinks'] = async (urls, opts, signal, progress) => {
    if (signal.aborted) throw new GitEditError('CANCELLED', 'The link check was cancelled.');
    const ignored = opts.ignoreDomains.map(domainKey).filter((d) => d !== '');
    const isIgnored = (u: URL) => {
      const host = matchKey(u.hostname);
      return ignored.some((d) => host === d || host.endsWith(`.${d}`));
    };
    const unique = [...new Set(urls)].filter((u) => {
      const parsed = httpUrlOf(u);
      return parsed !== null && !isIgnored(parsed);
    });
    const c = await loadCache();
    const results = new Map<string, ExternalLinkCheck>();
    const maxAge = opts.cacheHours * 3600_000;
    const t0 = now();
    /** Cached answers are served only while they pass today's checks (no request is made for them). */
    const servable = (u: string, hit: ExternalLinkCheck) => {
      if (refusedAsWritten(new URL(u))) return false;
      if (hit.location === undefined) return true;
      const to = httpUrlOf(hit.location);
      return to !== null && !isIgnored(to) && !refusedAsWritten(to);
    };
    for (const u of unique) {
      const hit = c.get(u);
      if (hit && maxAge > 0 && t0 - Date.parse(hit.checkedAt) < maxAge && servable(u, hit)) results.set(u, hit);
    }
    const todo = unique.filter((u) => !results.has(u));
    const total = unique.length;
    let done = results.size;
    let last = Number.NEGATIVE_INFINITY;
    const report = (force = false) => {
      const t = now();
      if (!force && t - last < 100) return;
      last = t;
      progress({ phase: 'links', message: 'Checking links to other websites', completed: done, total, fraction: total ? done / total : 1 });
    };
    report(true);
    if (todo.length > 0 && o.links.isOnline?.() === false) {
      throw new GitEditError('NETWORK', 'This computer is offline, so links to other websites cannot be checked.', { retryable: true });
    }

    const timeoutMs = Math.round(Math.min(Math.max(opts.timeoutSeconds, 1), 120) * 1000);
    const gates = new HostGates(o.perHost ?? 2, o.hostSpacingMs ?? 250, () => performance.now());
    const fresh = new Map<string, ExternalLinkCheck>();
    let answered = 0;

    /** Per run and name: whether every address it resolves to is public (or it cannot be resolved here). */
    const names = new Map<string, Promise<boolean>>();
    const publicName = (hostname: string): Promise<boolean> => {
      let verdict = names.get(hostname);
      if (!verdict) {
        // Bounded here too: a resolver that ignores the signal or the timeout cannot hold up the run.
        verdict = withDeadline(resolveAddresses(hostname, { timeoutMs, signal }), timeoutMs, signal).then(
          (addresses) => addresses.every(isPublicAddress),
          (err: unknown) => {
            if (signal.aborted || isGitEditError(err, 'CANCELLED')) throw new GitEditError('CANCELLED', 'The link check was cancelled.', { cause: err });
            // Not resolvable here (an unknown name, offline, a proxy that resolves names itself): the request goes
            // ahead and the transport reports what it finds (an unknown host is `broken`).
            return true;
          },
        );
        names.set(hostname, verdict);
      }
      return verdict;
    };
    /** Why a destination must not be requested, or `null` when it may be. */
    const refusal = async (u: URL): Promise<NonNullable<ExternalLinkCheck['notChecked']> | null> => {
      if (isIgnored(u)) return 'ignored-domain';
      if (privateAllowed(u)) return null;
      if (refusedAsWritten(u)) return 'private-address';
      if (addressLiteral(u.hostname) !== null) return null;
      return (await publicName(u.hostname)) ? null : 'private-address';
    };

    const checkOne = async (url: string): Promise<ExternalLinkCheck> => {
      const checkedAt = new Date(now()).toISOString();
      const ask = async (target: string, method: 'HEAD' | 'GET') => {
        const host = hostnameOf(target) ?? '';
        const release = await gates.acquire(host, signal);
        try {
          return await o.links.request(target, { method, timeoutMs, signal, headers: LINK_HEADERS });
        } finally {
          release();
        }
      };
      // The parsed form is what is checked and requested, so the transport cannot read the host differently.
      let target = new URL(url);
      const seen = new Set([target.href]);
      /** The chain of permanent redirects at the start: the first one's code and where the chain ends. */
      let permanentCode = 0;
      let permanentEnd = '';
      let onlyPermanent = true;
      /** The status of the redirect that led to `target` (none for the link itself). */
      let via: number | undefined;
      for (let hop = 0; ; hop++) {
        const current = target.href;
        // Checked before every request: the link and each redirect target. Never cached, never with the target.
        const refused = await refusal(target);
        if (refused) return { url, status: 'error', ...(via !== undefined ? { code: via } : {}), notChecked: refused, checkedAt };
        let res: { readonly status: number; readonly location: string | null };
        try {
          res = await ask(current, 'HEAD');
          if (HEAD_REFUSED.has(res.status)) res = await ask(current, 'GET');
        } catch (err) {
          if (signal.aborted || isGitEditError(err, 'CANCELLED')) throw new GitEditError('CANCELLED', 'The link check was cancelled.', { cause: err });
          if (err instanceof LinkRequestError) {
            if (err.kind === 'timeout') return { url, status: 'timeout', checkedAt };
            if (err.kind === 'dns') return { url, status: 'broken', checkedAt };
          }
          return { url, status: 'error', checkedAt };
        }
        answered++;
        const { status, location } = res;
        if (status >= 300 && status < 400 && status !== 304 && location) {
          let next: URL;
          try {
            next = new URL(location, current);
          } catch {
            return { url, status: 'error', code: status, checkedAt };
          }
          if (next.protocol !== 'http:' && next.protocol !== 'https:') return { url, status: 'error', code: status, checkedAt };
          const isPermanent = status === 301 || status === 308;
          if (onlyPermanent && isPermanent) {
            if (permanentCode === 0) permanentCode = status;
            permanentEnd = next.href;
          } else onlyPermanent = false;
          // Loops and long chains cannot be followed by readers either.
          if (hop >= (o.maxRedirects ?? 5) || seen.has(next.href)) return { url, status: 'error', code: status, checkedAt };
          seen.add(next.href);
          target = next;
          via = status;
          continue;
        }
        if (status >= 200 && status < 300) {
          if (permanentCode !== 0) return { url, status: 'redirect', code: permanentCode, location: permanentEnd, checkedAt };
          return { url, status: 'ok', code: status, checkedAt };
        }
        if (status === 404 || status === 410) return { url, status: 'broken', code: status, checkedAt };
        return { url, status: 'error', code: status, checkedAt };
      }
    };

    // Round-robin over hosts so the pool does not queue up behind one slow host.
    const queue = interleaveByHost(todo);
    let next = 0;
    const worker = async () => {
      while (next < queue.length) {
        if (signal.aborted) throw new GitEditError('CANCELLED', 'The link check was cancelled.');
        const url = queue[next++]!;
        const r = await checkOne(url);
        fresh.set(url, r);
        done++;
        report();
      }
    };
    const pool = Array.from({ length: Math.min(o.concurrency ?? 8, queue.length) }, worker);
    const settled = await Promise.allSettled(pool);
    const failure = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (failure) {
      gates.dispose();
      throw signal.aborted ? new GitEditError('CANCELLED', 'The link check was cancelled.', { cause: failure.reason }) : failure.reason;
    }
    // Every host "unknown" and not a single HTTP answer: this computer is most likely offline, not every site gone.
    const dnsFailures = [...fresh.values()].filter((r) => r.status === 'broken' && r.code === undefined);
    if (answered === 0 && dnsFailures.length > 1) for (const r of dnsFailures) fresh.set(r.url, { url: r.url, status: 'error', checkedAt: r.checkedAt });
    for (const [u, r] of fresh) {
      results.set(u, r);
      // Only answers a server gave are kept: an unknown host may just be a resolver hiccup.
      if (r.status === 'ok' || r.status === 'redirect' || (r.status === 'broken' && r.code !== undefined)) c.set(u, r);
    }
    report(true);
    if (fresh.size > 0) await saveCache();
    return unique.map((u) => results.get(u)!).filter(Boolean);
  };

  return {
    async dictionaryList() {
      return Promise.all(
        catalogue.map(async (d) => ({
          lang: d.lang,
          installed: d.bundled === true || (await installed(d)),
          bundled: d.bundled === true,
          bytes: d.aff.bytes + d.dic.bytes,
        })),
      );
    },
    async dictionaryInstall(lang, signal, progress) {
      const info = entry(lang);
      if (info.bundled || (await installed(info))) return;
      for (;;) {
        const pending = installs.get(lang);
        if (!pending) break;
        // Another window installs the same language: share its result (and try again if it failed). This caller's
        // own cancel still works while it waits.
        await Promise.race([pending.catch(() => {}), aborted(signal)]);
        if (signal.aborted) throw new GitEditError('CANCELLED', 'The download was cancelled.');
        if (await installed(info)) return;
      }
      const p = install(info, signal, progress).finally(() => installs.delete(lang));
      installs.set(lang, p);
      await p;
    },
    async dictionaryRemove(lang) {
      const info = entry(lang);
      await installs.get(lang)?.catch(() => {});
      await rm(paths(info.lang).dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    },
    async dictionaryRead(lang) {
      const info = entry(lang);
      const missing = (why: string) =>
        new GitEditError('NOT_FOUND', `The ${info.name} dictionary is ${why}. Install it again in Settings.`, { details: { lang: info.lang } });
      if (!(await installed(info))) throw missing('not installed');
      const p = paths(info.lang);
      const [aff, dic] = await Promise.all([readFile(p.aff), readFile(p.dic)]).catch(() => {
        throw missing('not installed');
      });
      if (aff.byteLength !== info.aff.bytes || sha256(aff) !== info.aff.sha256 || dic.byteLength !== info.dic.bytes || sha256(dic) !== info.dic.sha256) {
        log(`the ${info.lang} dictionary failed verification; it reads as not installed`);
        throw missing('damaged');
      }
      return { aff: new Uint8Array(aff.buffer, aff.byteOffset, aff.byteLength), dic: new Uint8Array(dic.buffer, dic.byteOffset, dic.byteLength) };
    },
    checkExternalLinks: checkLinks,
  };
}

/**
 * Per-host request gates: at most `perHost` requests at a time and `spacingMs` between request starts to one host.
 * Waiting is cancellable.
 */
class HostGates {
  readonly #gates = new Map<string, { active: number; lastStart: number; waiters: Set<() => void> }>();
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  constructor(
    readonly perHost: number,
    readonly spacingMs: number,
    readonly clock: () => number,
  ) {}

  async acquire(host: string, signal: AbortSignal): Promise<() => void> {
    let g = this.#gates.get(host);
    if (!g) {
      g = { active: 0, lastStart: Number.NEGATIVE_INFINITY, waiters: new Set() };
      this.#gates.set(host, g);
    }
    for (;;) {
      if (signal.aborted) throw new GitEditError('CANCELLED', 'The link check was cancelled.');
      if (g.active < this.perHost) {
        const wait = g.lastStart + this.spacingMs - this.clock();
        if (wait <= 0) {
          g.active++;
          g.lastStart = this.clock();
          let released = false;
          const gate = g;
          return () => {
            if (released) return;
            released = true;
            gate.active--;
            // Every waiter re-checks; each removes itself (deleting during Set iteration is safe).
            for (const w of gate.waiters) w();
          };
        }
        await this.#sleep(wait, signal);
        continue;
      }
      const gate = g;
      await new Promise<void>((resolve) => {
        const done = () => {
          gate.waiters.delete(done);
          signal.removeEventListener('abort', done);
          resolve();
        };
        gate.waiters.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
    }
  }

  #sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#timers.delete(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#timers.add(timer);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  dispose(): void {
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();
  }
}

/**
 * The link transport over a WHATWG `fetch` with `redirect: 'manual'` (Node's fetch: tests and the fallback when
 * Electron's `net` is unavailable). Node's fetch returns the real 3xx answer with its `Location`.
 */
export function createFetchTransport(fetchImpl: (url: string, init: RequestInit) => Promise<Response>): LinkTransport {
  return {
    async request(url, o) {
      if (o.signal.aborted) throw new GitEditError('CANCELLED', 'The link check was cancelled.');
      const timeout = AbortSignal.timeout(o.timeoutMs);
      try {
        const res = await fetchImpl(url, {
          method: o.method,
          redirect: 'manual',
          credentials: 'omit',
          headers: { ...o.headers },
          signal: AbortSignal.any([o.signal, timeout]),
        });
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        return { status: res.status, location };
      } catch (err) {
        if (o.signal.aborted) throw new GitEditError('CANCELLED', 'The link check was cancelled.', { cause: err });
        if (timeout.aborted) throw new LinkRequestError('timeout', `No answer within ${o.timeoutMs} ms.`);
        throw classifyFetchError(err);
      }
    },
  };
}

/** Node fetch errors: `TypeError('fetch failed')` with a `cause.code` from the socket or resolver. */
export function classifyFetchError(err: unknown): LinkRequestError {
  const cause = (err as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  const code = typeof cause?.code === 'string' ? cause.code : '';
  const message = typeof cause?.message === 'string' ? cause.message : err instanceof Error ? err.message : String(err);
  if (code === 'ENOTFOUND') return new LinkRequestError('dns', message);
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'ETIMEDOUT') return new LinkRequestError('timeout', message);
  return new LinkRequestError('network', message);
}

function interleaveByHost(urls: readonly string[]): string[] {
  const byHost = new Map<string, string[]>();
  for (const u of urls) {
    const h = hostnameOf(u) ?? '';
    const list = byHost.get(h);
    if (list) list.push(u);
    else byHost.set(h, [u]);
  }
  const lists = [...byHost.values()];
  const out: string[] = [];
  for (let i = 0; out.length < urls.length; i++) for (const l of lists) if (i < l.length) out.push(l[i]!);
  return out;
}

function hostnameOf(url: string): string | null {
  return httpUrlOf(url)?.hostname.toLowerCase() ?? null;
}

function httpUrlOf(url: string): URL | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

/** A URL hostname as `ignoreDomains` entries are matched: lower case, no trailing dots, IPv6 without brackets. */
function matchKey(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.+$/, '');
}

/** An `ignoreDomains` entry in the form of {@link matchKey} (`Bücher.de.` → `xn--bcher-kva.de`). */
function domainKey(domain: string): string {
  const key = matchKey(domain.trim());
  return (key.includes(':') ? '' : domainToASCII(key)) || key;
}

/** The default resolver: Node's `dns.lookup` (the system resolver Node's `fetch` connects with), every address. */
async function lookupAddresses(hostname: string): Promise<readonly string[]> {
  try {
    return (await lookup(hostname, { all: true, verbatim: true })).map((a) => a.address);
  } catch (err) {
    throw classifyFetchError({ cause: err });
  }
}

/** `p`, or a {@link LinkRequestError} `timeout` after `timeoutMs`, or `CANCELLED` when `signal` aborts first. */
export function withDeadline<T>(p: Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(new GitEditError('CANCELLED', 'The link check was cancelled.'));
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      done();
      reject(new GitEditError('CANCELLED', 'The link check was cancelled.'));
    };
    const timer = setTimeout(() => {
      done();
      reject(new LinkRequestError('timeout', `No answer within ${timeoutMs} ms.`));
    }, timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        done();
        resolve(v);
      },
      (err: unknown) => {
        done();
        reject(err);
      },
    );
  });
}

const STATUSES: ReadonlySet<string> = new Set(['ok', 'broken', 'redirect', 'timeout', 'error']);

/** A cached result as stored in app data, or `null` when it does not look like one. */
function sanitizeResult(url: string, v: unknown): ExternalLinkCheck | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  if (r['url'] !== url || typeof r['status'] !== 'string' || !STATUSES.has(r['status']) || typeof r['checkedAt'] !== 'string') return null;
  if (Number.isNaN(Date.parse(r['checkedAt']))) return null;
  const code = typeof r['code'] === 'number' && Number.isInteger(r['code']) ? r['code'] : undefined;
  const location = typeof r['location'] === 'string' && /^https?:\/\//i.test(r['location']) ? r['location'] : undefined;
  return {
    url,
    status: r['status'] as ExternalLinkCheck['status'],
    checkedAt: r['checkedAt'],
    ...(code !== undefined ? { code } : {}),
    ...(location !== undefined ? { location } : {}),
  };
}

/** Resolves when `signal` aborts (never otherwise; the listener goes away with the signal). */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function concat(chunks: readonly Uint8Array[], size: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]!.byteLength === size) return chunks[0]!;
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Temp file in the same folder, then rename over the target (Windows: a few retries while a reader holds it). */
async function writeAtomic(target: string, bytes: Uint8Array): Promise<void> {
  const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, bytes);
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, target);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (attempt < 5 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
        continue;
      }
      await rm(tmp, { force: true });
      throw err;
    }
  }
}
