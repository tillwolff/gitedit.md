import { dirname, isAbsolute, resolve } from 'node:path';
import { GitEditError } from '@gitedit/platform';
import type { RepositoryFolderPurpose } from '@gitedit/platform-electron';
import { canonicalHostKey, stripLongPrefix } from '@gitedit/platform-node';
import { FOLDERS_PER_CALL, inChunks } from './host-restart';
import type { RecentRepositoryStore } from './recent';

/**
 * Repository folders main trusts, and the grants it hands to the host (NFR-07, SEC-02). The host opens, initializes
 * and clones only into folders main granted (`HostMainApi.allowRepositoryFolders`); main is trusted, the renderer is
 * not, so a path the renderer names is granted only when it comes from a trusted source or the user confirms it in a
 * native message box (which the renderer cannot fake).
 *
 * Trusted sources: folder dialog results (and the repository roots the host discovers above them), launch paths
 * (command line, second instance), main's own recent repositories (for opening), folders the user confirmed before,
 * and a new folder directly inside a clone destination parent the user picked (for cloning).
 *
 * Folders are compared as they are on disk ({@link canonicalHostKey}), except a network share or device path on
 * Windows ({@link isRemoteSpelling}) the renderer names: that one is compared by its text and looked up only when main
 * trusts that very spelling, so a renderer cannot make main sign in to a share (until the user allows it in the box).
 */
export interface RepositoryFolderGrants {
  /** Trusts paths main got from a trusted source without granting them yet (launch paths; granted on confirm). */
  trust(absPaths: readonly string[]): void;
  /**
   * Trusts and grants folder dialog results and launch paths (and the repository roots above them) in the host;
   * resolves with those repository roots.
   */
  grant(absPaths: readonly string[]): Promise<readonly string[]>;
  /** A clone destination parent the user picked: a new folder directly inside it may be cloned into. */
  allowCloneParent(absPath: string): void;
  /**
   * Whether main trusts `absPath` (a dialog result, a discovered root, a launch path or a confirmed folder). A network
   * share or device path main did not trust by that text is `false` without any look at the disk.
   */
  isTrusted(absPath: string): boolean;
  /**
   * Grants `absPath` in the host for `purpose`: at once when main trusts it, else after `ask` (the native message box)
   * returns `true`. Resolves `false` when the user declined.
   */
  confirm(absPath: string, purpose: RepositoryFolderPurpose, ask: (absPath: string, purpose: RepositoryFolderPurpose) => Promise<boolean>): Promise<boolean>;
  /**
   * B3 (NFR-05): grants every folder granted so far again, in a host process started after the one before crashed (a new
   * host knows no grants, and the open windows open their repositories in it again).
   */
  regrant(): Promise<void>;
}

export interface RepositoryFolderGrantsOptions {
  /** `HostMainApi.allowRepositoryFolders` on main's own host connection. */
  allowInHost(absPaths: readonly string[]): Promise<readonly string[]>;
  readonly recent: Pick<RecentRepositoryStore, 'list'>;
}

const PURPOSES: ReadonlySet<unknown> = new Set<RepositoryFolderPurpose>(['open', 'init', 'clone']);

/** Comparison key of a folder, the same as the host's for its grants (short names, case and links resolved). */
const folderKey = canonicalHostKey;

/** Comparison key of a folder by its text alone, with no disk access (separators, long-path prefix, NFC, case). */
function textKey(absPath: string): string {
  const k = resolve(stripLongPrefix(absPath))
    .normalize('NFC')
    .replace(/[\\/]+$/, '');
  return process.platform === 'win32' || process.platform === 'darwin' ? k.toLowerCase() : k;
}

/**
 * Whether looking `absPath` up reaches past the local disks: on Windows, a network share (`\\server\share`,
 * `//server/share`, `\\?\UNC\server\share`) or a device path (`\\.\…`). Windows signs in to a share as soon as a path
 * on it is opened, a `realpath` included, so main looks up such a path only when it trusts that very spelling (NFR-07).
 */
function isRemoteSpelling(absPath: string): boolean {
  return process.platform === 'win32' && /^[\\/]{2}/.test(resolve(stripLongPrefix(absPath)));
}

export function createRepositoryFolderGrants(o: RepositoryFolderGrantsOptions): RepositoryFolderGrants {
  const trusted = new Set<string>();
  const cloneParents = new Set<string>();
  // The same folders by their text: a remote spelling is compared by it before anything is looked up.
  const trustedText = new Set<string>();
  const cloneParentText = new Set<string>();

  /** A local path, or a remote spelling of one of `texts`: main may look it up. */
  const mayLookUp = (absPath: string, texts: ReadonlySet<string>) => !isRemoteSpelling(absPath) || texts.has(textKey(absPath));
  const trust = (absPaths: readonly string[]) => {
    for (const p of absPaths) {
      trustedText.add(textKey(p));
      trusted.add(folderKey(p));
    }
  };
  const isTrusted = (absPath: string) => mayLookUp(absPath, trustedText) && trusted.has(folderKey(absPath));
  /** Every folder handed to the host, by its key (for {@link RepositoryFolderGrants.regrant}). */
  const granted = new Map<string, string>();
  const grant = async (absPaths: readonly string[]) => {
    trust(absPaths);
    const paths = absPaths.map((p) => resolve(p));
    for (const p of paths) granted.set(textKey(p), p);
    const roots = await o.allowInHost(paths);
    trust(roots);
    return roots;
  };
  const inRecent = async (absPath: string) => {
    const list = await o.recent.list().catch(() => []);
    // A remote spelling only by its text: the renderer named it (main's own list may hold shares the user opened).
    if (isRemoteSpelling(absPath)) {
      const text = textKey(absPath);
      return list.some((r) => textKey(r.absPath) === text);
    }
    const key = folderKey(absPath);
    return list.some((r) => folderKey(r.absPath) === key);
  };

  return {
    trust,
    grant,
    allowCloneParent(absPath) {
      cloneParentText.add(textKey(absPath));
      cloneParents.add(folderKey(absPath));
    },
    isTrusted,
    async confirm(absPath, purpose, ask) {
      if (typeof absPath !== 'string' || absPath.length > 32 * 1024 || absPath.includes('\0') || !isAbsolute(absPath)) {
        throw new GitEditError('INVALID_ARGUMENT', 'The folder must be an absolute path.');
      }
      if (!PURPOSES.has(purpose)) throw new GitEditError('INVALID_ARGUMENT', 'Unknown purpose for a repository folder.', { details: { purpose } });
      const parent = dirname(resolve(absPath));
      // Nothing is looked up for a share the renderer named before the user allows it in the message box.
      const ok =
        isTrusted(absPath) ||
        (purpose === 'clone' && mayLookUp(parent, cloneParentText) && cloneParents.has(folderKey(parent))) ||
        (purpose === 'open' && (await inRecent(absPath))) ||
        (await ask(resolve(absPath), purpose));
      if (!ok) return false;
      await grant([absPath]);
      return true;
    },
    async regrant() {
      // In parts the host takes (`allowRepositoryFolders` takes at most 100 paths a call).
      for (const part of inChunks([...granted.values()], FOLDERS_PER_CALL)) trust(await o.allowInHost(part));
    },
  };
}
