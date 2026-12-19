import { GitEditError, isGitEditError } from '@gitedit/platform';
import { wasSignedIn } from './ai-runtime-install';
import type { DownloadedRuntimeKind, RuntimeAccount, RuntimeInstaller } from './ai-runtime-types';

/**
 * What the GitHub Copilot and Codex adapters share (D-42): the automatic runtime update after a GitEdit.md update,
 * the account while a runtime downloads, and waiting for a promise until a signal aborts.
 */

/** A runtime update that runs: what the account reads meanwhile, and its outcome (why it failed, or `null`). */
export interface RuntimeUpdate {
  account: RuntimeAccount;
  /** Resolves when it is over: with why it failed, or `null` once the new version is installed. */
  done: Promise<GitEditError | null>;
}

/**
 * One account provider's automatic runtime update (D-42). When a GitEdit.md update moved the pinned version, the older
 * install is still there and the login is still in the runtime's home: that is no sign-out. The account reads
 * `signing-in` ("Updating Codex… 42%") while the new version downloads in the background, and calls that need the
 * runtime wait for it. That happens only for a user who signed in from GitEdit.md and did not sign out since
 * (`SIGNED_IN_FLAG` in the home), at most once per process (a program security software removes again would otherwise
 * be downloaded again and again), and not after a sign-in began (a sign-in installs with its own progress; one that
 * failed or was cancelled does not start the download again). The installer shares one download between an update
 * and a sign-in.
 */
export interface RuntimeUpdater {
  /** The update that runs, or `null`. */
  readonly running: RuntimeUpdate | null;
  /** The older install ({@link RuntimeInstaller.previous}), or `null`; a failure to look is logged. */
  older(): Promise<{ readonly version: string } | null>;
  /** Starts the update, or joins the one that runs; `null` when none is due (see above). */
  begin(): Promise<RuntimeUpdate | null>;
  /** A sign-in began: no update starts by itself from now on. */
  stopAutomatic(): void;
  /** Why the last update failed, once (the account reports it as signed out with the reason); then `null`. */
  takeFailure(): GitEditError | null;
  /** Ends a running update's download (the adapter is disposed). */
  dispose(): void;
}

export function createRuntimeUpdater(o: {
  readonly kind: DownloadedRuntimeKind;
  /** "GitHub Copilot", "Codex". */
  readonly name: string;
  readonly installer: RuntimeInstaller;
  /** The runtime's home, where `SIGNED_IN_FLAG` is. */
  readonly home: string;
  readonly log: (message: string, err?: unknown) => void;
}): RuntimeUpdater {
  let update: RuntimeUpdate | null = null;
  let failed: GitEditError | null = null;
  let mayUpdate = true;
  let disposed = false;
  const lifetime = new AbortController();
  const doing = `Updating ${o.name}…`;
  const installing = `Installing the ${o.name} update…`;

  async function older(): Promise<{ readonly version: string } | null> {
    if (!o.installer.previous) return null;
    return o.installer.previous(o.kind).catch((err: unknown) => {
      o.log(`${o.kind}: could not look for an older install`, err);
      return null;
    });
  }

  return {
    get running() {
      return update;
    },
    older,
    async begin() {
      if (update) return update;
      if (!mayUpdate || !(await wasSignedIn(o.home))) return null;
      const from = await older();
      if (!from || disposed) return null;
      if (update) return update;
      // A sign-in that began meanwhile installs itself.
      if (!mayUpdate) return null;
      mayUpdate = false;
      o.log(`${o.kind}: updating from ${from.version}`);
      const u: RuntimeUpdate = { account: signingInWith(doing), done: Promise.resolve(null) };
      u.done = o.installer
        .ensure(o.kind, {
          signal: lifetime.signal,
          onProgress: (received, total) => {
            u.account = signingInWith(downloadMessage(doing, installing, received, total));
          },
        })
        .then(
          () => null,
          (err: unknown) => {
            const e = isGitEditError(err) ? err : new GitEditError('IO_ERROR', `${o.name} could not be updated. Try again.`, { cause: err });
            o.log(`${o.kind}: the update failed`, e);
            return e;
          },
        )
        .then((failure) => {
          if (update === u) update = null;
          if (failure && !disposed) failed = failure;
          return failure;
        });
      update = u;
      return u;
    },
    stopAutomatic() {
      mayUpdate = false;
    },
    takeFailure() {
      const f = failed;
      failed = null;
      return f;
    },
    dispose() {
      disposed = true;
      lifetime.abort();
    },
  };
}

/** The account while a runtime downloads or starts: `signing-in` with what happens. */
export function signingInWith(message: string): RuntimeAccount {
  return { status: 'signing-in', name: null, plan: null, verification: null, message };
}

/**
 * A download's progress in words: the percent while it downloads, then that it is installed (checking the hash and
 * unpacking take seconds, and longer while security software scans the new programs; D-42).
 */
export function downloadMessage(doing: string, installing: string, received: number, total: number): string {
  if (total > 0 && received >= total) return installing;
  return total > 0 ? `${doing} ${Math.min(100, Math.floor((received * 100) / total))}%` : doing;
}

/** What a call stopped by the user rejects with. */
export function cancelled(): GitEditError {
  return new GitEditError('CANCELLED', 'Stopped.');
}

/**
 * `p`, or `CANCELLED` as soon as the signal aborts (the work itself goes on; its result is dropped, a late rejection
 * too, so the host never sees it unhandled).
 */
export function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(cancelled());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}
