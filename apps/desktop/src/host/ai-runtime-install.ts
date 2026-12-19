import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs';
import { chmod, mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import manifestJson from './ai-runtimes.json';
import type { DownloadedRuntimeKind as RuntimeKind, RuntimeInstaller } from './ai-runtime-types';
import { entrySegments, pathMatcher, readTar, TarError } from './tar';

/**
 * The AI account runtimes are downloaded on first use, not shipped (D-42): GitEdit.md never passes either vendor's
 * program on, the user's computer fetches the vendor's published npm package. `ai-runtimes.json` (written by
 * `scripts/ai-runtimes.mjs`) pins, per runtime and platform, the tarball, its size and npm's sha512 integrity.
 *
 * - The tarball streams to a temp file through the host's network stack while it is hashed; nothing is unpacked before
 *   the hash matches the pinned one, and an answer longer than the pinned size stops at once (no disk filled first).
 * - The tar reader (`tar.ts`) writes only regular files and folders under npm's `package/` folder, minus the runtime's
 *   leave-out patterns (Codex's `voice/`). Links are skipped, and a path that could leave the folder (absolute, `..`)
 *   fails the install: a genuine vendor package never has one.
 * - It unpacks into a temp folder next to the version folder and renames it into place, then writes the marker
 *   (`.gitedit-installed.json`) last: a folder without the marker is an install that broke off and is replaced.
 *   Temp files of an install that was killed go before the next one checks the free space; older versions go after a
 *   successful install (until then {@link RuntimeInstaller.previous} reports them, so an update is not a sign-out).
 *   The pinned build's own folder is never an older install, also when its program went missing.
 * - A failed download or unpack answers only once the files it wrote are closed, so its temp files really go (a file
 *   stream may open its file after the pipeline into it already failed).
 * - Concurrent `ensure()` calls for one runtime share one download; each caller's signal cancels only its own wait, and
 *   the download stops (and its files go) once every caller cancelled.
 * - Progress ends with `received === total` once every byte arrived; checking and unpacking (seconds for Codex while a
 *   virus scanner reads the new executables) report nothing more, so a caller shows "Installing…" from then on.
 */
export interface RuntimeInstallerOptions {
  /** `<userData>/ai/runtimes`; each runtime installs into `<dir>/<kind>/<version>/`. */
  readonly dir: string;
  /** The host's network stack (system proxy and certificates). */
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** This computer's (`process.platform`, `process.arch`) by default; tests pass others. */
  readonly platform?: string;
  readonly arch?: string;
  /** The pinned builds; default `ai-runtimes.json`. */
  readonly manifest?: RuntimeManifest;
  readonly log?: (message: string, err?: unknown) => void;
  /** Free space of a folder; `fs.statfs` by default (tests pass a full disk). */
  readonly statfs?: (dir: string) => Promise<{ readonly bavail: number | bigint; readonly bsize: number | bigint }>;
}

/** One platform's build of a runtime, as `scripts/ai-runtimes.mjs` pins it (D-42). */
export interface RuntimeBuild {
  /** `name@version` of the npm package. */
  readonly package: string;
  readonly tarball: string;
  /** npm's `dist.integrity`: `sha512-<base64>`. */
  readonly integrity: string;
  /** Bytes of the tarball (the download). */
  readonly size: number;
  /** Bytes of the unpacked package (npm's `dist.unpackedSize`), for the free-space check. */
  readonly unpackedSize: number;
  /** The main executable, relative to the package folder (POSIX separators). */
  readonly executable: string;
}

/** A runtime's pinned version and builds (D-42). */
export interface RuntimeManifestEntry {
  /** What messages call it: "GitHub Copilot", "Codex". */
  readonly name: string;
  readonly version: string;
  /** Glob patterns of package files the installer leaves out (`*`, `?`, `**`; see `pathMatcher` in `tar.ts`). */
  readonly leaveOut: readonly string[];
  /** Builds by `<process.platform>-<process.arch>`. */
  readonly platforms: Readonly<Record<string, RuntimeBuild>>;
}

/** The pinned runtimes by kind, the shape of `ai-runtimes.json` (D-42). */
export type RuntimeManifest = Readonly<Record<RuntimeKind, RuntimeManifestEntry>>;

/** The pinned runtimes (`ai-runtimes.json`). */
export const RUNTIME_MANIFEST: RuntimeManifest = manifestJson;

/**
 * What installing `kind` downloads on a computer, for messages such as "Downloading GitHub Copilot (about 62 MB)":
 * `bytes` and `label` are `null` when the runtime has no build for the computer.
 */
export function runtimeDownload(
  kind: RuntimeKind,
  o: { readonly platform?: string; readonly arch?: string; readonly manifest?: RuntimeManifest } = {},
): { readonly name: string; readonly version: string; readonly platform: string; readonly bytes: number | null; readonly label: string | null } {
  const entry = (o.manifest ?? RUNTIME_MANIFEST)[kind];
  const platform = `${o.platform ?? process.platform}-${o.arch ?? process.arch}`;
  const build = Object.hasOwn(entry.platforms, platform) ? entry.platforms[platform] : undefined;
  return { name: entry.name, version: entry.version, platform, bytes: build?.size ?? null, label: build ? aboutMegabytes(build.size) : null };
}

/** "about 62 MB" (decimal megabytes, as download sizes are shown elsewhere). */
export function aboutMegabytes(bytes: number): string {
  return `about ${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/**
 * The file in a runtime's home that says the user signed in there from GitEdit.md (D-42). The adapters write it after
 * a sign-in and remove it on sign-out; after a GitEdit.md update that moved the pin, an older install updates by
 * itself only while the file is there, so a user who signed out gets no download of 65 to 170 MB nobody asked for.
 */
export const SIGNED_IN_FLAG = '.gitedit-signed-in';

/** Writes or removes {@link SIGNED_IN_FLAG} in `home`; a failure is logged (the worst outcome is an update that waits for a sign-in). */
export async function rememberSignedIn(home: string, signedIn: boolean, log: (message: string, err?: unknown) => void = () => {}): Promise<void> {
  const file = join(home, SIGNED_IN_FLAG);
  try {
    if (signedIn) {
      await mkdir(home, { recursive: true });
      await writeFile(file, `${new Date().toISOString()}\n`);
    } else await rm(file, { force: true });
  } catch (err) {
    log(`ai runtime: could not ${signedIn ? 'write' : 'remove'} ${file}`, err);
  }
}

/** Whether {@link SIGNED_IN_FLAG} is in `home`: the user signed in there and did not sign out since. */
export async function wasSignedIn(home: string): Promise<boolean> {
  return stat(join(home, SIGNED_IN_FLAG)).then(
    (s) => s.isFile(),
    () => false,
  );
}

/** The installer of the pinned AI runtimes (D-42); see {@link RuntimeInstallerOptions} for how it works. */
export function createRuntimeInstaller(o: RuntimeInstallerOptions): RuntimeInstaller & Required<Pick<RuntimeInstaller, 'previous'>> {
  const manifest = o.manifest ?? RUNTIME_MANIFEST;
  const os = o.platform ?? process.platform;
  const platform = `${os}-${o.arch ?? process.arch}`;
  const log = o.log ?? (() => {});
  const freeSpace = o.statfs ?? statfs;
  /** The running download per runtime (callers join it). */
  const jobs = new Map<RuntimeKind, Job>();
  /** The last job per runtime, settled or not: the next one waits for it (a cancelled job may still be cleaning up). */
  const lastJob = new Map<RuntimeKind, Promise<unknown>>();
  /** Runtimes whose older versions were looked for in this process. */
  const tidied = new Set<RuntimeKind>();

  const locate = (kind: RuntimeKind) => {
    if (!Object.hasOwn(manifest, kind)) throw new GitEditError('INVALID_ARGUMENT', `There is no AI runtime called "${String(kind)}".`);
    const entry = manifest[kind];
    const build = Object.hasOwn(entry.platforms, platform) ? (entry.platforms[platform] ?? null) : null;
    const root = join(o.dir, kind);
    const dir = join(root, entry.version);
    return { entry, build, root, dir, executable: build ? join(dir, ...build.executable.split('/')) : null };
  };

  async function installed(kind: RuntimeKind): Promise<Installed | null> {
    const at = locate(kind);
    if (!at.build || !at.executable) return null;
    try {
      const marker = JSON.parse(await readFile(join(at.dir, MARKER), 'utf8')) as Partial<Marker>;
      // The marker names what was installed: a build for another architecture (the x64 app replaced by the arm64 one
      // on the same Windows) or another pin of the same version reads as not installed.
      if (marker.version !== at.entry.version || marker.platform !== platform || marker.integrity !== at.build.integrity) return null;
      return (await stat(at.executable)).isFile() ? { dir: at.dir, executable: at.executable } : null;
    } catch {
      return null;
    }
  }

  /**
   * See {@link RuntimeInstaller.previous}: a finished install of the runtime other than the pinned build for this
   * computer. The pinned build's own folder never counts, also when `installed()` refuses it because its program went
   * missing (security software removed it): downloading the same build again is no update, and an adapter that
   * updated on every look would download it again and again.
   */
  async function previous(kind: RuntimeKind): Promise<{ readonly version: string } | null> {
    const at = locate(kind);
    if (!at.build || (await installed(kind))) return null;
    for (const name of await names(at.root)) {
      if (name.startsWith('.')) continue;
      try {
        const marker = JSON.parse(await readFile(join(at.root, name, MARKER), 'utf8')) as Partial<Marker>;
        if (marker.runtime !== kind || typeof marker.version !== 'string') continue;
        if (marker.version === at.entry.version && marker.platform === platform && marker.integrity === at.build.integrity) continue;
        return { version: marker.version };
      } catch {
        // Not a finished install.
      }
    }
    return null;
  }

  /** Removes the entries of the runtime's folder `which` picks: older versions, temp files of broken installs. */
  async function remove(root: string, which: (name: string) => boolean): Promise<void> {
    for (const name of await names(root)) {
      if (!which(name)) continue;
      // A file still in use (Windows) stays until the next install looks again.
      await rm(join(root, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch((err: unknown) =>
        log(`ai runtime: could not remove ${join(root, name)}`, err),
      );
    }
  }

  async function download(file: string, name: string, build: RuntimeBuild, signal: AbortSignal, progress: Progress): Promise<void> {
    const host = new URL(build.tarball).host;
    let res: Response;
    try {
      res = await o.fetch(build.tarball, { method: 'GET', redirect: 'follow', credentials: 'omit', signal });
    } catch (err) {
      if (signal.aborted) throw cancelled();
      throw new GitEditError('NETWORK', `Could not download ${name}. Check the connection and try again.`, { cause: err, retryable: true });
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new GitEditError('NETWORK', `Could not download ${name}: ${host} answered ${res.status}. Try again later.`, {
        retryable: res.status === 408 || res.status === 429 || res.status >= 500,
        details: { url: build.tarball, status: res.status },
      });
    }
    if (!res.body) throw new GitEditError('NETWORK', `Could not download ${name}: ${host} sent nothing. Try again later.`, { retryable: true });
    const length = Number(res.headers.get('content-length'));
    const total = Number.isSafeInteger(length) && length > 0 ? length : build.size;
    const hash = createHash('sha512');
    const reader = res.body.getReader();
    let received = 0;
    let reported = 0;
    progress(0, total);
    async function* chunks(): AsyncGenerator<Uint8Array> {
      try {
        for (;;) {
          let r: ReadableStreamReadResult<Uint8Array>;
          try {
            r = await reader.read();
          } catch (err) {
            if (signal.aborted) throw cancelled();
            throw new GitEditError('NETWORK', `The download of ${name} broke off. Check the connection and try again.`, { cause: err, retryable: true });
          }
          if (r.done) return;
          received += r.value.byteLength;
          // More than the pinned size can never match: stop before a wrong or endless answer fills the disk.
          if (received > build.size) throw mismatch(name);
          hash.update(r.value);
          const now = Date.now();
          if (now - reported >= PROGRESS_MS) {
            reported = now;
            progress(received, Math.max(total, received));
          }
          yield r.value;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
    await writeAll(chunks(), createWriteStream(file, { flags: 'wx' }), signal);
    // The last report says "every byte arrived" even when the server's length was off.
    progress(received, received);
    if (`sha512-${hash.digest('base64')}` !== build.integrity) throw mismatch(name);
  }

  async function extract(file: string, staging: string, entry: RuntimeManifestEntry, build: RuntimeBuild, signal: AbortSignal): Promise<void> {
    await mkdir(staging);
    const leftOut = pathMatcher(entry.leaveOut);
    const made = new Set<string>([staging]);
    const folder = async (dir: string) => {
      if (made.has(dir)) return;
      await mkdir(dir, { recursive: true });
      made.add(dir);
    };
    let found = false;
    const unzip = createGunzip({ chunkSize: 64 * 1024 });
    const input = createReadStream(file, { highWaterMark: 64 * 1024 });
    input.on('error', (err) => unzip.destroy(err));
    input.pipe(unzip);
    try {
      await readTar(unzip, async (e, body) => {
        if (signal.aborted) throw cancelled();
        const segments = entrySegments(e.path);
        if (!segments)
          throw new GitEditError('IO_ERROR', `The download of ${entry.name} holds a file outside its folder, so it was not installed.`, {
            details: { path: e.path },
          });
        // npm packs everything into `package/`, which becomes the version folder.
        if (segments[0] !== 'package' || segments.length < 2) return;
        const parts = segments.slice(1);
        const path = parts.join('/');
        if (leftOut(path, e.type === 'directory')) return;
        const target = join(staging, ...parts);
        if (e.type === 'directory') return folder(target);
        if (e.type !== 'file') {
          // Links could point anywhere; no runtime needs one (scripts/ai-runtimes.mjs checks that).
          log(`ai runtime: skipped the ${e.type} ${path} of ${entry.name}`);
          return;
        }
        await folder(dirname(target));
        const executable = path === build.executable || (e.mode & 0o111) !== 0;
        await writeAll(body, createWriteStream(target, { mode: executable ? 0o755 : 0o644 }), signal);
        // The create mode passes through the umask; the runtime must be runnable whatever it is.
        if (executable && os !== 'win32') await chmod(target, 0o755);
        if (path === build.executable) found = true;
      });
    } finally {
      input.destroy();
      unzip.destroy();
    }
    if (!found) throw new GitEditError('IO_ERROR', `The download of ${entry.name} does not hold its program, so it was not installed.`);
  }

  async function install(kind: RuntimeKind, signal: AbortSignal, progress: Progress): Promise<Installed> {
    const at = locate(kind);
    const { entry, build } = at;
    if (!build || !at.executable) throw unsupported(entry.name, platform);
    // The job before (a cancelled one finishing late) may have installed it.
    const ready = await installed(kind);
    if (ready) return ready;
    if (signal.aborted) throw cancelled();
    const id = randomBytes(6).toString('hex');
    const file = join(at.root, `.download-${id}.tgz`);
    const staging = join(at.root, `.staging-${id}`);
    try {
      await mkdir(at.root, { recursive: true });
      // Temp files of an install that was killed (up to the size of the install) would count as used space. Nothing
      // else writes them now: jobs per runtime run one after the other and the app runs once (single-instance lock).
      await remove(at.root, isTemp);
      await checkSpace(freeSpace, at.root, build.size + build.unpackedSize, entry.name);
      await download(file, entry.name, build, signal, progress);
      await extract(file, staging, entry, build, signal);
      await rm(file, { force: true });
      if (signal.aborted) throw cancelled();
      // A version folder without the marker broke off earlier (or was damaged): replaced as a whole.
      await rm(at.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      await renameFolder(staging, at.dir, entry.name, signal);
      const marker: Marker = {
        runtime: kind,
        version: entry.version,
        platform,
        package: build.package,
        integrity: build.integrity,
        executable: build.executable,
        installedAt: new Date().toISOString(),
      };
      await writeFile(join(at.dir, `${MARKER}.tmp`), `${JSON.stringify(marker, null, 2)}\n`);
      await rename(join(at.dir, `${MARKER}.tmp`), join(at.dir, MARKER));
    } catch (err) {
      await rm(file, { force: true }).catch(() => {});
      await rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
      if (signal.aborted) throw cancelled();
      log(`ai runtime: installing ${kind} ${entry.version} (${platform}) failed`, err);
      throw installError(err, entry.name);
    }
    log(`ai runtime: installed ${kind} ${entry.version} (${platform})`);
    tidied.add(kind);
    await remove(at.root, (name) => name !== entry.version);
    return { dir: at.dir, executable: at.executable };
  }

  function start(kind: RuntimeKind): Job {
    const ctrl = new AbortController();
    const callers = new Set<Caller>();
    const last: Job['last'] = { progress: null };
    const report: Progress = (received, total) => {
      last.progress = [received, total];
      for (const c of callers) tell(c, received, total);
    };
    const before = lastJob.get(kind) ?? Promise.resolve();
    const promise = before
      .then(() => install(kind, ctrl.signal, report))
      .finally(() => {
        // Before any caller hears the result: a caller that asks again right away starts afresh.
        if (jobs.get(kind) === job) jobs.delete(kind);
      });
    const job: Job = { ctrl, callers, last, promise };
    lastJob.set(
      kind,
      promise.then(
        () => {},
        () => {},
      ),
    );
    jobs.set(kind, job);
    return job;
  }

  function tell(caller: Caller, received: number, total: number): void {
    try {
      caller.progress(received, total);
    } catch (err) {
      log('ai runtime: a progress listener failed', err);
    }
  }

  return {
    installed,
    previous,
    async ensure(kind, { signal, onProgress }) {
      if (signal.aborted) throw cancelled();
      const at = locate(kind);
      if (!at.build) throw unsupported(at.entry.name, platform);
      const ready = jobs.has(kind) ? null : await installed(kind);
      if (ready) {
        if (!tidied.has(kind)) {
          tidied.add(kind);
          await remove(at.root, (name) => name !== at.entry.version);
        }
        return ready;
      }
      if (signal.aborted) throw cancelled();
      const job = jobs.get(kind) ?? start(kind);
      // A token per call, not the listener: two calls with the same function are still two callers.
      const caller: Caller = { progress: onProgress ?? (() => {}) };
      job.callers.add(caller);
      return new Promise<Installed>((resolve, reject) => {
        const onAbort = () => {
          job.callers.delete(caller);
          if (job.callers.size > 0) return reject(cancelled());
          // The last caller left: stop the download and answer once its files are gone. A new caller from now on
          // starts a new job (after this one settled).
          if (jobs.get(kind) === job) jobs.delete(kind);
          job.ctrl.abort();
          void job.promise.then(
            () => reject(cancelled()),
            () => reject(cancelled()),
          );
        };
        signal.addEventListener('abort', onAbort, { once: true });
        // A caller that joins late hears the last progress at once; after the listener, so one that cancels from it
        // is handled like any other cancel.
        if (job.last.progress) tell(caller, ...job.last.progress);
        job.promise.then(
          (result) => {
            if (signal.aborted) return;
            signal.removeEventListener('abort', onAbort);
            job.callers.delete(caller);
            resolve(result);
          },
          (err: unknown) => {
            if (signal.aborted) return;
            signal.removeEventListener('abort', onAbort);
            job.callers.delete(caller);
            reject(err);
          },
        );
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------------- helpers

type Installed = { readonly dir: string; readonly executable: string };
type Progress = (received: number, total: number) => void;
/** One `ensure()` call waiting for a job. */
type Caller = { readonly progress: Progress };

interface Job {
  readonly ctrl: AbortController;
  /** The callers still waiting. */
  readonly callers: Set<Caller>;
  /** The last progress, for a caller that joins late. */
  readonly last: { progress: [number, number] | null };
  readonly promise: Promise<Installed>;
}

/** What the marker file records; written last, so its presence means a complete install. */
interface Marker {
  readonly runtime: RuntimeKind;
  readonly version: string;
  readonly platform: string;
  readonly package: string;
  readonly integrity: string;
  readonly executable: string;
  readonly installedAt: string;
}

const MARKER = '.gitedit-installed.json';
/** The temp files of an install next to the version folders (`.download-<id>.tgz`, `.staging-<id>`). */
const isTemp = (name: string): boolean => name.startsWith('.download-') || name.startsWith('.staging-');
/** Progress at most this often (it crosses RPC as account updates). */
const PROGRESS_MS = 100;

function cancelled(): GitEditError {
  return new GitEditError('CANCELLED', 'The download was cancelled.');
}

function unsupported(name: string, platform: string): GitEditError {
  return new GitEditError('UNSUPPORTED', `${name} is not available for this computer (${platform}).`, { details: { platform } });
}

function mismatch(name: string): GitEditError {
  return new GitEditError('IO_ERROR', `The download of ${name} did not match the expected file. Try again.`, { retryable: true });
}

/**
 * `source` into the file stream `out`; settles only once `out` closed its file. A pipeline can fail before the stream
 * even opened its file (a download longer than the pinned size fails at its second chunk, a busy disk opens late), and
 * the stream then opens and closes the file afterwards: a removal of the temp file that ran before would leave the
 * file behind once it is created.
 */
async function writeAll(source: AsyncIterable<Uint8Array>, out: WriteStream, signal: AbortSignal): Promise<void> {
  const closed = new Promise<void>((resolve) => {
    if (out.closed) resolve();
    else out.once('close', () => resolve());
  });
  try {
    await pipeline(source, out, { signal });
  } finally {
    await closed;
  }
}

async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/** Refuses an install that can not fit (download plus unpacked files); an unknown amount lets the writes decide. */
async function checkSpace(measure: NonNullable<RuntimeInstallerOptions['statfs']>, dir: string, bytes: number, name: string): Promise<void> {
  let free: number;
  try {
    const s = await measure(dir);
    free = Number(s.bavail) * Number(s.bsize);
  } catch {
    return;
  }
  if (Number.isFinite(free) && free < bytes)
    throw new GitEditError('IO_ERROR', `There is not enough free space on the disk to install ${name}. It needs ${aboutMegabytes(bytes)}.`);
}

/** How long a refused rename of the unpacked folder is tried again (as npm's graceful-fs does on Windows). */
const RENAME_RETRY_MS = 60_000;

/**
 * Renames the unpacked folder into place. Windows refuses (`EPERM`, `EACCES`, `EBUSY`) while security software
 * checks the new executables, which can take tens of seconds for a few hundred megabytes, so a refusal is tried again
 * with growing waits for up to a minute. Still refused: an `IO_ERROR` that says why, not "not allowed to write".
 */
export async function renameFolder(
  from: string,
  to: string,
  name: string,
  signal: AbortSignal,
  o: { readonly rename?: (from: string, to: string) => Promise<void>; readonly sleep?: (ms: number) => Promise<void>; readonly limitMs?: number } = {},
): Promise<void> {
  const move = o.rename ?? rename;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const limit = o.limitMs ?? RENAME_RETRY_MS;
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      await move(from, to);
      return;
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw err;
      if (waited >= limit)
        throw new GitEditError('IO_ERROR', `${name} could not be installed: security software is still checking its files. Try again in a minute.`, {
          cause: err,
          retryable: true,
        });
      if (signal.aborted) throw cancelled();
      const wait = Math.min(100 * attempt, 2000, limit - waited);
      await sleep(wait);
      waited += wait;
      if (signal.aborted) throw cancelled();
    }
  }
}

/**
 * Any failure of an install → the `GitEditError` the sign-in shows. The system's own text (with paths in the user's
 * folder) stays in `cause` and the log, not in the message.
 */
function installError(err: unknown, name: string): GitEditError {
  if (isGitEditError(err)) return err;
  const code = (err as { code?: unknown } | null)?.code;
  if (err instanceof TarError || (typeof code === 'string' && code.startsWith('Z_')))
    return new GitEditError('IO_ERROR', `The download of ${name} could not be unpacked. Try again.`, { cause: err, retryable: true });
  if (code === 'ENOSPC') return new GitEditError('IO_ERROR', `There is not enough free space on the disk to install ${name}.`, { cause: err });
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')
    return new GitEditError('IO_ERROR', `${name} could not be installed because GitEdit.md is not allowed to write to its folder.`, { cause: err });
  if (code === 'EBUSY')
    return new GitEditError('IO_ERROR', `${name} could not be installed because another program is using its files. Try again in a moment.`, {
      cause: err,
      retryable: true,
    });
  return new GitEditError('IO_ERROR', `${name} could not be installed. Try again.`, { cause: err, retryable: true });
}
