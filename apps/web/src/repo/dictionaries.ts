import { GitEditError, isGitEditError } from '@gitedit/platform';
import { requestWriterLock, type LockManagerLike, type OpfsDirectoryHandle } from '@gitedit/platform-web';
import { DICTIONARY_CATALOGUE, type DictionaryFile, type DictionaryInfo } from '@gitedit/spell/catalogue';
import { hostedDictionaryPath } from './hosted-dictionaries';

/**
 * Spelling dictionaries in the browser (FR-CHECK-13, D-33; the web plan's phase 4, F57): the repo worker's side of
 * Settings > Checks > Languages, as `apps/desktop/src/host/checks-host.ts` is the desktop's. English (US) ships with the
 * app (the checks worker loads it itself); every other language of the pinned catalogue is downloaded on demand from the
 * app's own origin (`hosted-dictionaries.ts`: no third party sees who adds which language), checked against the
 * catalogue's size and SHA-256, and kept in OPFS under `dictionaries/<lang>/` next to `repos/`.
 *
 * - `meta.json` is removed first and written last, so a language whose files are half written reads as not installed.
 * - `read` checks size and hash again, so a damaged copy is never used ("Install it again in Settings").
 * - One tab installs a language at a time (a Web Lock per language); another tab that asks meanwhile waits for it and
 *   then finds it installed. Cancelling (`signal`) keeps nothing.
 */
export interface WebDictionaries {
  /** Every language of the catalogue: built in (English (US)), installed in this origin's storage, or not. */
  list(): Promise<{ lang: string; installed: boolean; bundled: boolean; bytes: number }[]>;
  /**
   * Downloads and keeps `lang` (nothing when it is built in or installed). `INVALID_ARGUMENT` for a language outside
   * the catalogue, `NETWORK` (retryable), `CONFLICT` when a file does not match its pinned size or hash, `IO_ERROR`,
   * `CANCELLED` (`signal`; nothing is kept).
   */
  install(lang: string, signal: AbortSignal, progress: (p: { phase: string; message: string; fraction?: number }) => void): Promise<void>;
  /** Removes `lang`'s files (nothing for a built-in language or one that is not installed). */
  remove(lang: string): Promise<void>;
  /**
   * `lang`'s files, checked against the catalogue's size and SHA-256. `NOT_FOUND` when it is not installed or damaged;
   * a damaged copy then reads as not installed, so it can be downloaded again.
   */
  read(lang: string): Promise<{ aff: Uint8Array; dic: Uint8Array }>;
}

export interface WebDictionariesOptions {
  /** The origin's OPFS root; dictionaries live in its `dictionaries/` folder. */
  readonly root: OpfsDirectoryHandle;
  /** Default `fetch`. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** The origin that serves the dictionaries (`hosted-dictionaries.ts`); default this worker's own. */
  readonly origin?: string;
  /** Default `navigator.locks`. */
  readonly locks?: LockManagerLike;
  /** Default the pinned catalogue (tests pass a small one). */
  readonly catalogue?: readonly DictionaryInfo[];
  /** Longest a download may take (default 5 minutes, as on the desktop). */
  readonly downloadTimeoutMs?: number;
  readonly now?: () => number;
}

/** The folder next to `repos/` (`paths.ts`); never a repository's name, which has a `+` or is a plain name under `repos/`. */
export const DICTIONARIES_DIR = 'dictionaries';

interface Meta {
  readonly lang: string;
  readonly package: string;
  readonly version: string;
  readonly aff: { readonly bytes: number; readonly sha256: string };
  readonly dic: { readonly bytes: number; readonly sha256: string };
  readonly installedAt: string;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  let out = '';
  for (const b of digest) out += b.toString(16).padStart(2, '0');
  return out;
}

const isNotFound = (e: unknown) => (e as { name?: string } | null)?.name === 'NotFoundError' || (e as { name?: string } | null)?.name === 'TypeMismatchError';

export function createWebDictionaries(o: WebDictionariesOptions): WebDictionaries {
  const catalogue = o.catalogue ?? DICTIONARY_CATALOGUE;
  const doFetch = o.fetch ?? ((url, init) => fetch(url, init));
  /** Where the app serves `info`'s file (`hosted-dictionaries.ts`), not the CDN the catalogue names. */
  const urlOf = (info: DictionaryInfo, kind: 'aff' | 'dic') =>
    new URL(hostedDictionaryPath(info.package, info.version, kind), o.origin ?? globalThis.location.origin).href;
  const now = o.now ?? Date.now;

  const entry = (lang: string): DictionaryInfo => {
    const info = catalogue.find((d) => d.lang === lang);
    if (!info)
      throw new GitEditError('INVALID_ARGUMENT', `"${String(lang)}" is not a language of the dictionary catalogue.`, { details: { lang: String(lang) } });
    return info;
  };

  async function folder(lang: string, create: boolean): Promise<OpfsDirectoryHandle | null> {
    try {
      const all = await o.root.getDirectoryHandle(DICTIONARIES_DIR, { create });
      return await all.getDirectoryHandle(lang, { create });
    } catch (e) {
      if (!create && isNotFound(e)) return null;
      throw e;
    }
  }

  async function readFile(dir: OpfsDirectoryHandle, name: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer());
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async function writeFile(dir: OpfsDirectoryHandle, name: string, bytes: Uint8Array): Promise<void> {
    const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
    try {
      await w.write(bytes);
      await w.close();
    } catch (e) {
      await w.abort().catch(() => {});
      throw e;
    }
  }

  /** Installed = `meta.json` names the catalogue's version and hashes, and both files have the pinned size. */
  async function installed(info: DictionaryInfo): Promise<boolean> {
    if (info.bundled) return true;
    const dir = await folder(info.lang, false);
    if (!dir) return false;
    const raw = await readFile(dir, 'meta.json');
    if (!raw) return false;
    let meta: Partial<Meta>;
    try {
      meta = JSON.parse(new TextDecoder().decode(raw)) as Partial<Meta>;
    } catch {
      return false;
    }
    if (meta.version !== info.version || meta.aff?.sha256 !== info.aff.sha256 || meta.dic?.sha256 !== info.dic.sha256) return false;
    const size = async (name: string) => {
      try {
        return (await (await dir.getFileHandle(name)).getFile()).size;
      } catch {
        return -1;
      }
    };
    return (await size('index.aff')) === info.aff.bytes && (await size('index.dic')) === info.dic.bytes;
  }

  async function download(info: DictionaryInfo, kind: 'aff' | 'dic', signal: AbortSignal, onBytes: (n: number) => void): Promise<Uint8Array> {
    const file: DictionaryFile = info[kind];
    const url = urlOf(info, kind);
    const timeout = AbortSignal.timeout(o.downloadTimeoutMs ?? 5 * 60_000);
    const both = AbortSignal.any([signal, timeout]);
    const fail = (reason: string, cause?: unknown) =>
      new GitEditError('NETWORK', `The ${info.name} dictionary could not be downloaded (${reason}). Check the connection and try again.`, {
        retryable: true,
        details: { lang: info.lang, url },
        ...(cause !== undefined ? { cause } : {}),
      });
    const stopped = (err: unknown) => {
      if (signal.aborted) return new GitEditError('CANCELLED', 'The download was cancelled.', { cause: err });
      if (timeout.aborted) return fail('it took too long', err);
      return isGitEditError(err) ? err : fail(err instanceof Error ? err.message : String(err), err);
    };
    let res: Response;
    try {
      // No cookies or referrer; the pinned hash decides, not the server.
      res = await doFetch(url, { method: 'GET', redirect: 'follow', credentials: 'omit', referrerPolicy: 'no-referrer', signal: both });
    } catch (err) {
      throw stopped(err);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw fail(`HTTP ${res.status}`);
    }
    const out = new Uint8Array(file.bytes);
    let size = 0;
    try {
      const reader = res.body?.getReader();
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (size + value.byteLength > file.bytes) {
            size += value.byteLength;
            await reader.cancel().catch(() => {});
            break;
          }
          out.set(value, size);
          size += value.byteLength;
          onBytes(value.byteLength);
        }
      } else {
        const all = new Uint8Array(await res.arrayBuffer());
        size = all.byteLength;
        if (size <= file.bytes) out.set(all);
        onBytes(all.byteLength);
      }
    } catch (err) {
      throw stopped(err);
    }
    const mismatch = (what: string) =>
      new GitEditError('CONFLICT', `The downloaded ${info.name} dictionary did not match its pinned ${what}, so it was not installed.`, {
        details: { lang: info.lang, url },
      });
    if (size !== file.bytes) throw mismatch('size');
    if ((await sha256Hex(out)) !== file.sha256) throw mismatch('checksum');
    return out;
  }

  async function install(info: DictionaryInfo, signal: AbortSignal, progress: (p: { phase: string; message: string; fraction?: number }) => void) {
    const total = info.aff.bytes + info.dic.bytes;
    let done = 0;
    let last = 0;
    const report = (force = false) => {
      const t = now();
      if (!force && t - last < 100) return;
      last = t;
      progress({ phase: 'download', message: `Downloading ${info.name}`, fraction: total ? Math.min(1, done / total) : 1 });
    };
    report(true);
    const aff = await download(info, 'aff', signal, (n) => ((done += n), report()));
    const dic = await download(info, 'dic', signal, (n) => ((done += n), report()));
    if (signal.aborted) throw new GitEditError('CANCELLED', 'The download was cancelled.');
    const meta: Meta = {
      lang: info.lang,
      package: info.package,
      version: info.version,
      aff: { bytes: info.aff.bytes, sha256: info.aff.sha256 },
      dic: { bytes: info.dic.bytes, sha256: info.dic.sha256 },
      installedAt: new Date(now()).toISOString(),
    };
    try {
      const dir = (await folder(info.lang, true))!;
      // meta.json goes first and comes back last: in between the language reads as not installed.
      await dir.removeEntry('meta.json').catch(() => {});
      await writeFile(dir, 'index.aff', aff);
      await writeFile(dir, 'index.dic', dic);
      await writeFile(dir, 'meta.json', new TextEncoder().encode(`${JSON.stringify(meta, null, 2)}\n`));
    } catch (err) {
      throw new GitEditError('IO_ERROR', `The ${info.name} dictionary could not be saved: ${err instanceof Error ? err.message : String(err)}`, {
        details: { lang: info.lang },
        cause: err,
      });
    }
    report(true);
  }

  /** One install per language across the origin's tabs: a Web Lock per language (`dictionary:<lang>`), queued. */
  async function underLock<T>(lang: string, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw new GitEditError('CANCELLED', 'The download was cancelled.');
    const lock = await requestWriterLock(`dictionary:${lang}`, { wait: true, signal, ...(o.locks ? { locks: o.locks } : {}) }).catch((err: unknown) => {
      // In the dictionary's words, not the repository lock's.
      if (isGitEditError(err, 'CANCELLED')) throw new GitEditError('CANCELLED', 'The download was cancelled.', { cause: err });
      if (isGitEditError(err, 'IO_ERROR'))
        throw new GitEditError('IO_ERROR', 'The download could not be coordinated with the other tabs of this app. Try again.', { cause: err });
      throw err;
    });
    try {
      return await fn();
    } finally {
      lock?.release();
    }
  }

  return {
    async list() {
      return Promise.all(
        catalogue.map(async (d) => ({ lang: d.lang, installed: await installed(d), bundled: d.bundled === true, bytes: d.aff.bytes + d.dic.bytes })),
      );
    },
    async install(lang, signal, progress) {
      const info = entry(lang);
      if (await installed(info)) return;
      await underLock(info.lang, signal, async () => {
        // Another tab may have installed it while this one waited.
        if (await installed(info)) return;
        await install(info, signal, progress);
      });
    },
    async remove(lang) {
      const info = entry(lang);
      if (info.bundled) return;
      await underLock(info.lang, new AbortController().signal, async () => {
        const all = await o.root.getDirectoryHandle(DICTIONARIES_DIR, { create: true });
        await all.removeEntry(info.lang, { recursive: true }).catch((e: unknown) => {
          if (!isNotFound(e)) throw e;
        });
      });
    },
    async read(lang) {
      const info = entry(lang);
      const missing = (why: string) =>
        new GitEditError('NOT_FOUND', `The ${info.name} dictionary is ${why}. Install it again in Settings.`, { details: { lang: info.lang } });
      if (info.bundled || !(await installed(info))) throw missing('not installed');
      const dir = await folder(info.lang, false);
      const [aff, dic] = dir ? await Promise.all([readFile(dir, 'index.aff'), readFile(dir, 'index.dic')]) : [null, null];
      if (!aff || !dic) throw missing('not installed');
      if (
        aff.byteLength !== info.aff.bytes ||
        dic.byteLength !== info.dic.bytes ||
        (await sha256Hex(aff)) !== info.aff.sha256 ||
        (await sha256Hex(dic)) !== info.dic.sha256
      ) {
        // Not installed from now on: Settings offers the download again instead of listing it as installed.
        await dir?.removeEntry('meta.json').catch(() => {});
        throw missing('damaged');
      }
      return { aff, dic };
    },
  };
}
