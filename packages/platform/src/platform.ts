import type { AppDataStore } from './appdata';
import type { FileSystem, Watcher } from './fs';
import type { ProcessRunner } from './process';
import type { AccountService, Dialogs, OpenExternal, ShellIntegration } from './shell';

/**
 * The composite platform (IMPLEMENTATION 2.6). The shared app is written against these interfaces only;
 * each shell supplies implementations. **Capabilities, not platform checks:** code branches on
 * {@link PlatformCapabilities} flags, never on `id` or `os` (the only exception is shortcut labels: Ctrl vs Cmd).
 *
 * Deviation from IMPLEMENTATION 2.6: `open()` returns the raw ports ({@link WorkspacePorts}) and the git engine
 * is composed from them by the shell (`@gitedit/git` depends on this package, not the other way round).
 */

export type PlatformId = 'desktop' | 'web-opfs' | 'web-fsa';
export type OsId = 'win' | 'mac' | 'linux' | 'other';

export interface PlatformCapabilities {
  /** Native folder dialog for choosing a repository. */
  readonly nativeFolderDialog: boolean;
  /** Clone from a URL (desktop: git CLI; web: sparse clone through the proxy). */
  readonly clone: boolean;
  /** "Reveal in file manager". */
  readonly revealInFileManager: boolean;
  /** One window per repository (desktop) vs. tabs (web). */
  readonly multipleWindows: boolean;
  /** Real git hooks, credential helpers and signing. */
  readonly gitHooks: boolean;
  /** Absolute host paths are meaningful (desktop). */
  readonly hostPaths: boolean;
  /** OS trash for deletes. */
  readonly trash: boolean;
}

export type WorkspaceHandle =
  | { readonly kind: 'path'; readonly path: string }
  | { readonly kind: 'opfs'; readonly repoId: string }
  | { readonly kind: 'fsa'; readonly handle: unknown };

export interface WorkspacePorts {
  readonly fs: FileSystem;
  readonly watcher: Watcher;
  /** Present on desktop only. */
  readonly processRunner?: ProcessRunner;
  /** Absolute root path on the host (desktop only). */
  readonly rootPath?: string;
}

export interface Platform {
  readonly id: PlatformId;
  readonly os: OsId;
  readonly capabilities: PlatformCapabilities;
  open(h: WorkspaceHandle): Promise<WorkspacePorts>;
  readonly accounts: AccountService;
  readonly dialogs: Dialogs;
  readonly external: OpenExternal;
  readonly shell: ShellIntegration;
  readonly appData: AppDataStore;
}

/** Allowed schemes for {@link OpenExternal} (IMPLEMENTATION 3.1 hardening). */
export const EXTERNAL_URL_SCHEMES: readonly string[] = ['https:', 'mailto:'];

/** `true` if `url` may be opened in the system browser / mail client. */
export function isAllowedExternalUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return EXTERNAL_URL_SCHEMES.includes(u.protocol);
  } catch {
    return false;
  }
}

/** Keyboard label for the primary modifier: `Ctrl` on Windows/Linux, `⌘` on macOS (design: "Ctrl S", "⌘ S"). */
export function modKeyLabel(os: OsId): string {
  return os === 'mac' ? '⌘' : 'Ctrl';
}

/** Formats a shortcut like the design does: key names separated by a space, no "+" (`Ctrl Shift Z`). */
export function formatShortcut(os: OsId, keys: readonly string[]): string {
  return keys.map((k) => (k === 'Mod' ? modKeyLabel(os) : k === 'Shift' && os === 'mac' ? '⇧' : k === 'Alt' && os === 'mac' ? '⌥' : k)).join(' ');
}
