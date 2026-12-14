import { GitEditError } from '@gitedit/platform';

/**
 * One writer per repository across tabs (web plan: "Several tabs on one repository"): a Web Lock named after the
 * repository. The tab that holds it writes the working tree and runs git; the others follow its changes through
 * `BroadcastChannel` (`channel.ts`) and ask the user to switch when they want to edit. The browser releases the lock
 * when the holding tab closes or crashes, so it never stays stuck.
 */

/** The part of `navigator.locks` this uses. */
export interface LockManagerLike {
  request(
    name: string,
    options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<unknown>,
  ): Promise<unknown>;
}

export interface WriterLock {
  readonly name: string;
  /** Lets the next tab in line take it. Idempotent. */
  release(): void;
}

/** The lock's name for a repository. */
export const writerLockName = (repoId: string): string => `gitedit:repo-writer:${repoId}`;

/**
 * Takes the writer lock of `repoId`. `wait: false` (the default) resolves with `null` at once when another tab holds
 * it; `wait: true` queues until it is free (cancel with `signal`: `CANCELLED`). `UNSUPPORTED` without Web Locks (`locks`: default
 * `navigator.locks`, `null` for none).
 */
export async function requestWriterLock(
  repoId: string,
  o: { wait?: boolean; signal?: AbortSignal; locks?: LockManagerLike | null } = {},
): Promise<WriterLock | null> {
  // `locks: null` stands for a browser without Web Locks (tests: Node 24 has `navigator.locks` of its own).
  const locks = o.locks === undefined ? (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks : o.locks;
  if (!locks) throw new GitEditError('UNSUPPORTED', 'This browser cannot coordinate tabs (no Web Locks).');
  const name = writerLockName(repoId);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  return new Promise<WriterLock | null>((resolve, reject) => {
    const options: { mode: 'exclusive'; ifAvailable?: boolean; signal?: AbortSignal } = { mode: 'exclusive' };
    if (!o.wait) options.ifAvailable = true;
    else if (o.signal) options.signal = o.signal;
    locks
      .request(name, options, async (lock) => {
        if (lock === null) {
          resolve(null);
          return;
        }
        let released = false;
        resolve({
          name,
          release: () => {
            if (released) return;
            released = true;
            release();
          },
        });
        await held;
      })
      .catch((e: unknown) => {
        const aborted = typeof e === 'object' && e !== null && 'name' in e && (e as { name: unknown }).name === 'AbortError';
        reject(
          aborted
            ? new GitEditError('CANCELLED', 'Stopped waiting for the other tab.', { cause: e })
            : new GitEditError('IO_ERROR', 'Could not take the repository lock.', { cause: e }),
        );
      });
  });
}
