import { describe, expect, it } from 'vitest';
import { GITHUB_HANDED_KEY, NO_HANDED, readHandedNote, tokenId, withHanded, withoutHanded, withSettled } from '../src/host/github-handed';

/**
 * The host's note of the GitHub tokens git was handed (FR-REPO-03, NFR-07). A token stays noted until a Sign out or
 * another account erased it from git's helpers, also across clean stops (a git outside GitEdit.md may keep a copy, and
 * `git credential reject` exits 0 also when a helper could not erase); only `pending` (not erased after the command, the
 * next start erases it) is cleared by a clean stop.
 */
const A = tokenId('github_pat_a');
const B = tokenId('github_pat_b');
const DIR = process.platform === 'win32' ? 'C:\\docs' : '/docs';

const store = (value: unknown) => ({
  async get<T>(key: string): Promise<T | undefined> {
    return (key === GITHUB_HANDED_KEY ? value : undefined) as T | undefined;
  },
});

describe('the note of the GitHub tokens git was handed (FR-REPO-03)', () => {
  it('keeps a token through a clean stop, until a Sign out or another account erased it', () => {
    const handed = withHanded(NO_HANDED, A, DIR);
    expect(handed).toEqual({ tokens: [A], pending: [A], folders: [DIR] });
    // A clean stop: every reject of the run succeeded, nothing for the next start to erase, but the token stays noted.
    const stopped = withSettled(handed, [A]);
    expect(stopped).toEqual({ tokens: [A], pending: [], folders: [DIR] });
    expect(withSettled(stopped, [A])).toBe(stopped);
    // Handed again in a later run: pending again.
    expect(withHanded(stopped, A, DIR)).toEqual({ tokens: [A], pending: [A], folders: [DIR] });
    expect(withHanded(withHanded(stopped, A), A, DIR)).toEqual({ tokens: [A], pending: [A], folders: [DIR] });
    // Sign out erased it: gone, with its folders once no token is left.
    const two = withHanded(stopped, B);
    expect(withoutHanded(two, [A])).toEqual({ tokens: [B], pending: [B], folders: [DIR] });
    expect(withoutHanded(withoutHanded(two, [A]), [B])).toBe(NO_HANDED);
    expect(withoutHanded(stopped, [B])).toBe(stopped);
  });

  it('reads a note, and one written before `pending` existed as all pending', async () => {
    expect(await readHandedNote(store({ tokens: [A, B], pending: [B, 'x'], folders: [DIR, 'relative'] }))).toEqual({
      tokens: [A, B],
      pending: [B],
      folders: [DIR],
    });
    // Earlier versions cleared the note at a clean stop: what they left, a host that ended first did not erase.
    expect(await readHandedNote(store({ tokens: [A], folders: [DIR] }))).toEqual({ tokens: [A], pending: [A], folders: [DIR] });
    expect(await readHandedNote(store(undefined))).toBe(NO_HANDED);
    expect(await readHandedNote(store({ tokens: ['not-a-hash'], pending: ['not-a-hash'] }))).toBe(NO_HANDED);
    expect(await readHandedNote(store([A]))).toBe(NO_HANDED);
  });
});
