/**
 * Shell services the app calls through the PAL (IMPLEMENTATION 2.6): native dialogs, opening URLs, the OS file
 * manager, and account state. Confirmation dialogs are always in-app (React), never native.
 */

export interface FileFilter {
  readonly name: string;
  /** Extensions without the dot: `['png', 'jpg']`. */
  readonly extensions: readonly string[];
}

export interface PickedFile {
  readonly name: string;
  /** Absolute host path (desktop only). */
  readonly path?: string;
  readonly size: number;
  readonly mime?: string;
  /** Present when the shell reads the content eagerly (web). Desktop reads through the host by `path`. */
  readonly bytes?: Uint8Array;
}

export interface Dialogs {
  /** Native folder picker. Resolves to an absolute host path, or `null` when cancelled. */
  pickFolder(o?: { title?: string; defaultPath?: string; buttonLabel?: string }): Promise<string | null>;
  /** Native file picker (asset insert, FR-ASSET-01). */
  pickFiles(o?: { title?: string; filters?: readonly FileFilter[]; multiple?: boolean }): Promise<PickedFile[]>;
}

/** Opens URLs outside the app. Only `https:` and `mailto:` are allowed; others reject with `PERMISSION_DENIED`. */
export interface OpenExternal {
  open(url: string): Promise<void>;
}

/** OS integration beyond URLs (desktop only; web implementations reject with `UNSUPPORTED`). */
export interface ShellIntegration {
  /** Shows the file in Explorer / Finder / the Linux file manager. `absPath` is a host path. */
  revealInFileManager(absPath: string): Promise<void>;
}

/**
 * A git host account as the UI sees it (never a token). `provider` is `github` on the desktop; the web app also has
 * `gitlab`, `bitbucket`, `azure` and `codeberg` (personal access tokens, D-60).
 */
export type AccountStatus =
  | { readonly provider: string; readonly state: 'signed-out' }
  | {
      readonly provider: string;
      readonly state: 'signing-in';
      readonly userCode?: string;
      readonly verificationUri?: string;
      /** Web: whether the sign-in running now keeps its refresh token ("Stay signed in on this browser"). */
      readonly staySignedIn?: boolean;
    }
  | {
      readonly provider: string;
      readonly state: 'signed-in';
      /** The account's name; `''` where the host's token was kept without a check (Bitbucket, Azure DevOps on the web). */
      readonly login: string;
      readonly avatarUrl?: string;
      readonly method: 'oauth' | 'device' | 'pat';
      /**
       * Browser sign-in through a GitHub App (F3, D-14): the page where the user chooses the repositories the app may
       * reach (its token works only there). Absent for personal access tokens.
       */
      readonly accessUrl?: string;
      /**
       * Web, browser sign-in: whether it renews itself ("Stay signed in on this browser"); otherwise it ends at
       * `expiresAt` (ms since the epoch, 8 hours after the sign-in).
       */
      readonly staySignedIn?: boolean;
      readonly expiresAt?: number;
    }
  | { readonly provider: string; readonly state: 'error'; readonly message: string };

/** The renderer never sees tokens; it sees account state only (IMPLEMENTATION 3.11). */
export interface AccountService {
  status(provider: string): Promise<AccountStatus>;
  signIn(provider: string, o?: { method: 'oauth' | 'device' | 'pat'; token?: string }): Promise<AccountStatus>;
  signOut(provider: string): Promise<void>;
}
