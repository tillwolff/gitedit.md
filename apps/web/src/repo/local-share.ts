import { GitEditError } from '@gitedit/platform';
import type { LocalDirectoryHandle } from '@gitedit/platform-web';
import { REPO_LOCAL_FOLDER, type RepoLocalFolderMessage } from './protocol';

/**
 * Handing a folder the page just picked to the repo worker (the local folder mode, F59; `repo-local-folder` in
 * `protocol.ts`): the page posts the folder's id and name with a port, then the handle on that port; the worker keeps
 * it and answers `{ ok }` there. Neither side reads the handle back from IndexedDB in that visit: Chromium on Windows
 * crashes reading a folder of the origin's own storage back from there (the e2e test's stand-in picker returns one),
 * and posting the same handle works.
 */

/** A folder as it is handed over. */
export interface SharedLocalFolder {
  readonly id: string;
  readonly name: string;
  readonly handle: LocalDirectoryHandle;
}

/** The worker side of the answer on the port. */
interface ShareAnswer {
  readonly ok: boolean;
}

/** The part of a `Worker` the page needs (structural, so tests pass a stand-in). */
export interface LocalShareWorker {
  postMessage(message: unknown, transfer: Transferable[]): void;
}

const notTaken = (cause?: unknown) => new GitEditError('IO_ERROR', 'The folder could not be handed to the browser storage. Open it again.', { cause });

/**
 * The page's side. `share` resolves once the worker has the folder and rejects (`IO_ERROR`) when it could not take
 * it; `fail` rejects every share still waiting, and every later one, with `reason`: the worker failed to start, or the
 * page terminated it, so no answer will come.
 */
export function localFolderSender(worker: LocalShareWorker) {
  let dead: GitEditError | null = null;
  const waiting = new Set<(reason: GitEditError) => void>();
  return {
    share(folder: SharedLocalFolder): Promise<void> {
      if (dead) return Promise.reject(dead);
      return new Promise<void>((resolve, reject) => {
        const channel = new MessageChannel();
        const settle = (reason: GitEditError | null) => {
          waiting.delete(settle);
          channel.port1.close();
          if (reason) reject(reason);
          else resolve();
        };
        waiting.add(settle);
        channel.port1.onmessage = (e: MessageEvent) => settle((e.data as ShareAnswer | null)?.ok === true ? null : notTaken());
        try {
          const message: RepoLocalFolderMessage = { type: REPO_LOCAL_FOLDER, id: folder.id, name: folder.name };
          worker.postMessage(message, [channel.port2]);
          channel.port1.postMessage(folder.handle);
        } catch (e) {
          settle(notTaken(e));
        }
      });
    },
    fail(reason: GitEditError): void {
      dead = reason;
      for (const settle of waiting) settle(reason);
    },
  };
}

/**
 * The worker's side, for a `repo-local-folder` message and its port: takes the handle that follows on the port, gives
 * it to `keep` and answers. A message that is not a folder handle, or one the browser could not pass
 * (`messageerror`), is answered `{ ok: false }`.
 */
export function receiveLocalFolder(port: MessagePort, message: RepoLocalFolderMessage, keep: (folder: SharedLocalFolder) => void): void {
  const answer = (ok: boolean) => {
    const a: ShareAnswer = { ok };
    port.postMessage(a);
    port.close();
  };
  port.onmessage = (e: MessageEvent) => {
    const handle = e.data as { kind?: unknown } | null;
    if (typeof handle !== 'object' || handle === null || handle.kind !== 'directory') return answer(false);
    keep({ id: message.id, name: message.name, handle: handle as LocalDirectoryHandle });
    answer(true);
  };
  port.onmessageerror = () => answer(false);
}
