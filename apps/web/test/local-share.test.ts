import { describe, expect, it } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import type { LocalDirectoryHandle } from '@gitedit/platform-web';
import { localFolderSender, receiveLocalFolder, type SharedLocalFolder } from '../src/repo/local-share';
import { REPO_LOCAL_FOLDER, isRepoLocalFolder } from '../src/repo/protocol';

const ID = '0123456789abcdef';
const handle = { kind: 'directory', name: 'handbook' } as unknown as LocalDirectoryHandle;

/** A repo worker that takes `repo-local-folder` messages as the real one does, keeping what it was handed. */
function fakeWorker() {
  const kept: SharedLocalFolder[] = [];
  return {
    kept,
    postMessage(message: unknown, transfer: Transferable[]) {
      // Structured clone, as a real worker gets it.
      const data = structuredClone(message);
      const port = transfer[0] as MessagePort;
      if (isRepoLocalFolder(data)) receiveLocalFolder(port, data, (f) => kept.push(f));
    },
  };
}

describe('handing a picked local folder to the repo worker (F59)', () => {
  it('resolves once the worker has the folder, which comes with its handle', async () => {
    const worker = fakeWorker();
    await localFolderSender(worker).share({ id: ID, name: 'handbook', handle });
    expect(worker.kept).toEqual([{ id: ID, name: 'handbook', handle }]);
  });

  it('rejects when the worker could not take the handle', async () => {
    const worker = fakeWorker();
    const notAHandle = { kind: 'file', name: 'a.md' } as unknown as LocalDirectoryHandle;
    await expect(localFolderSender(worker).share({ id: ID, name: 'a.md', handle: notAHandle })).rejects.toMatchObject({ code: 'IO_ERROR' });
    expect(worker.kept).toEqual([]);
  });

  it('rejects as IO_ERROR when the handle cannot be posted at all', async () => {
    const worker = {
      postMessage: () => {
        throw new DOMException('could not be cloned', 'DataCloneError');
      },
    };
    await expect(localFolderSender(worker).share({ id: ID, name: 'handbook', handle })).rejects.toMatchObject({ code: 'IO_ERROR' });
  });

  it('a worker that failed or was stopped: shares waiting and later ones reject instead of waiting for ever', async () => {
    const silent = { postMessage: () => {} };
    const sender = localFolderSender(silent);
    const waiting = sender.share({ id: ID, name: 'handbook', handle });
    const reason = new GitEditError('RPC_CLOSED', 'The repo worker was stopped.');
    sender.fail(reason);
    await expect(waiting).rejects.toBe(reason);
    await expect(sender.share({ id: ID, name: 'handbook', handle })).rejects.toBe(reason);
  });

  it('the worker takes only well-formed messages: a folder id of the store and a name', () => {
    expect(isRepoLocalFolder({ type: REPO_LOCAL_FOLDER, id: ID, name: 'handbook' })).toBe(true);
    expect(isRepoLocalFolder({ type: REPO_LOCAL_FOLDER, id: '../x', name: 'handbook' })).toBe(false);
    expect(isRepoLocalFolder({ type: REPO_LOCAL_FOLDER, id: ID })).toBe(false);
    expect(isRepoLocalFolder({ type: 'gitedit:repo-connect', id: ID, name: 'x' })).toBe(false);
  });
});
