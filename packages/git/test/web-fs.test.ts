/**
 * isomorphic-git's file system client over the PAL (`createIsoGitFs`, D-12): the Node-style codes isomorphic-git
 * checks, and an `EIO` that says what went wrong, since its message is all that reaches the person (F58: a clone in
 * WebKit showed only "EIO: <pack path>").
 */
import { describe, expect, it } from 'vitest';
import { GitEditError, type FileSystem } from '@gitedit/platform';
import { createIsoGitFs } from '../src/web/fs';

/** A file system whose every write fails with `error`. */
function failingWrites(error: unknown): FileSystem {
  return {
    writeFile: () => Promise.reject(error),
    stat: () => Promise.resolve(null),
  } as unknown as FileSystem;
}

/** The error `p` rejects with (a resolve fails the test). */
async function failure(p: Promise<unknown>): Promise<Error & { code: string }> {
  try {
    await p;
  } catch (e) {
    return e as Error & { code: string };
  }
  throw new Error('expected a rejection');
}

describe('createIsoGitFs errors', () => {
  it('names the file system message and the browser error in an EIO', async () => {
    const quota = new GitEditError('IO_ERROR', 'Could not write ".git/objects/pack/p.pack".', {
      details: { path: '.git/objects/pack/p.pack', cause: 'QuotaExceededError' },
      cause: new DOMException('The quota has been exceeded.', 'QuotaExceededError'),
    });
    const err = await failure(createIsoGitFs(failingWrites(quota)).promises.writeFile('/.git/objects/pack/p.pack', new Uint8Array(1)));
    expect(err.code).toBe('EIO');
    expect(err.message).toBe('EIO: /.git/objects/pack/p.pack (Could not write ".git/objects/pack/p.pack". QuotaExceededError: The quota has been exceeded.)');
    expect(err.cause).toBe(quota);
    // Without the browser's message.
    const bare = new GitEditError('IO_ERROR', 'Could not write "b".', { details: { cause: 'UnknownError' } });
    expect((await failure(createIsoGitFs(failingWrites(bare)).promises.writeFile('/b', 'x'))).message).toBe('EIO: /b (Could not write "b". UnknownError)');
  });

  it('does not repeat a browser error the message already names, and names a plain error', async () => {
    const full = new GitEditError('IO_ERROR', 'Could not write "a": UnknownError.', { details: { cause: 'UnknownError' } });
    const one = await failure(createIsoGitFs(failingWrites(full)).promises.writeFile('/a', 'x'));
    expect(one.message).toBe('EIO: /a (Could not write "a": UnknownError.)');
    const plain = await failure(createIsoGitFs(failingWrites(new TypeError('Bad buffer'))).promises.writeFile('/a', 'x'));
    expect(plain.message).toBe('EIO: /a (TypeError: Bad buffer)');
  });

  it('keeps the codes isomorphic-git checks plain', async () => {
    const missing = await failure(createIsoGitFs(failingWrites(new GitEditError('NOT_FOUND', 'gone'))).promises.writeFile('/a', 'x'));
    expect(missing.code).toBe('ENOENT');
    expect(missing.message).toBe('ENOENT: /a');
  });
});

describe('createIsoGitFs names (F58 review part 2)', () => {
  it('refuses to write, create or delete a name that is not NFC: the browser would store it as its NFC twin', async () => {
    const calls: string[] = [];
    const record = (name: string) => () => {
      calls.push(name);
      return Promise.resolve();
    };
    const fs = createIsoGitFs({
      writeFile: record('writeFile'),
      mkdir: record('mkdir'),
      remove: record('remove'),
      stat: () => Promise.resolve(null),
    } as unknown as FileSystem).promises;
    const nfd = '/docs/café.md';
    for (const p of [fs.writeFile(nfd, 'x'), fs.unlink(nfd), fs.mkdir('/café'), fs.rmdir('/café'), fs.symlink('x', nfd)])
      expect((await failure(p)).code).toBe('EINVAL');
    expect(calls).toEqual([]);
  });
});
