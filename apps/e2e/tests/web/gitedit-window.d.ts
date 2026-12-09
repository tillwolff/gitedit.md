/**
 * `window.__gitedit` in dev:web (set by packages/app/dev/main.tsx): the mock services (`AppServices` plus the `mock`
 * test hooks of packages/app/src/services/mock/mock.ts), as far as the web specs use them.
 *
 * Declared once for every spec in this folder: global interfaces merge across files, so two specs declaring
 * `Window.__gitedit` with different types do not compile (TS2717). Add members here, never in a spec.
 */

export interface GitEditWebGlobals {
  /** The mock AI provider and MCP client (dev:web `?ai=`; packages/app/src/services/mock/ai.ts). */
  readonly ai: {
    failNext(kind: 'auth' | 'offline' | 'too-long' | 'busy' | 'branch-wait'): void;
    /** Model requests so far, newest last (the members the specs read). */
    readonly requests: readonly { readonly model: string; readonly tools: readonly { readonly name: string }[] }[];
    /** The provider of each request (D-42). */
    readonly requestProviders: readonly string[];
    /** Finishes a sign-in that waits for the browser (D-42). */
    finishSignIn(provider: 'copilot' | 'codex', ok?: boolean): void;
    connectClient(name: string): void;
    callTool(
      client: string,
      name: string,
      input: Readonly<Record<string, unknown>>,
    ): Promise<{ readonly kind: string; readonly content?: readonly { readonly type: string; readonly text?: string }[]; readonly isError?: boolean }>;
  };
  readonly services: {
    readonly app: {
      readonly info: { readonly os: 'win' | 'mac' | 'linux' | 'other' };
      readonly gitProgram: { readonly state: { get(): GitEditGitProgram | null } };
    };
    readonly pages: { markdown(path: string): Promise<string> };
    /** Replaceable in a spec to record calls instead of opening the system browser. */
    readonly system: { openExternal(url: string): Promise<void> };
    readonly settings: {
      readonly value: { get(): GitEditUserSettings };
      update(patch: Partial<GitEditUserSettings>): Promise<void>;
    };
    readonly checks: {
      readonly state: { get(): GitEditChecksState };
      readonly personalWords: { get(): readonly string[] };
      /** "Clear all" in the Problems panel. */
      clear(): void;
    };
    /** The AI service (D-34), the members the specs read. */
    readonly ai: {
      readonly chat: { get(): { readonly status: 'idle' | 'running'; readonly entries: readonly { readonly kind: string }[] } };
      readonly activity: { get(): readonly { readonly caller: string; readonly tool: string; readonly changed: readonly string[] }[] };
      /** The models of every provider that is on (D-42). */
      readonly models: { get(): readonly { readonly ref: { readonly provider: string; readonly id: string }; readonly shared: boolean }[] };
    };
    /** Test hooks of the mock services. */
    readonly mock: {
      /** The page's text on the mock disk (written shortly after every edit, D-36); `undefined` when there is none. */
      pageText(path: string): string | undefined;
      /** The recovery draft an earlier version kept for a page (NFR-05, D-36; `?drafts=1`). */
      draftOf(path: string): { readonly text: string; readonly savedAt: string } | undefined;
      /** Another tool changes the file on disk (no text: an unrelated change); an open page takes it, marked (D-36). */
      simulateExternalChange(path: string, text?: string): void;
      /** The next call of `method` (`repositories.open`) rejects with a `GitEditError` of `code`. */
      failNext(method: string, code: string, message?: string): void;
      /** What the next Settings > Git "Choose…" picks (`version: null`: not git; `null`: the dialog is cancelled). */
      nextGitProgram(pick: { readonly path: string; readonly version: string | null } | null): void;
      /** A repository file outside the docs root (`.gitedit/checks.json`), `undefined` when it does not exist. */
      repoFile(path: string): string | undefined;
      /** Another program writes (`text`) or deletes (`null`) a repository file outside the docs root. */
      writeRepoFile(path: string, text: string | null): void;
      /** Files Settings > Checks "Open file" handed to the OS, oldest first. */
      openedFiles(): readonly string[];
    };
  };
}

/** `UserSettings` (packages/app/src/services/types.ts), the members the specs read. */
export interface GitEditUserSettings {
  readonly theme: string;
  readonly spellcheck: { readonly enabled: boolean; readonly languages: readonly string[] };
  readonly problemsPanel: { readonly open: boolean; readonly height: number };
  /** Settings > Appearance "Text size" (percent). */
  readonly fontScale: number;
  /** Settings > Pages and editing "Images from other websites". */
  readonly remoteImages: 'load' | 'click-to-load';
  /** The app-wide Read | Edit mode (FR-EDIT-01). */
  readonly pageMode: 'read' | 'edit';
  /** The chat panel's width (D-42). */
  readonly chatWidth: number;
  /** Settings > Spelling "Check while typing" (F31, D-57). */
  readonly checksWhileTyping: boolean;
}

/** `GitProgramView` (packages/app/src/services/types.ts). */
export interface GitEditGitProgram {
  readonly inUse: { readonly path: string; readonly version: string; readonly source: 'found' | 'chosen' | 'bundled'; readonly supported: boolean } | null;
  readonly chosenPath: string | null;
}

/** `ChecksState` (packages/app/src/services/types.ts), the members the specs read. */
export interface GitEditChecksState {
  readonly status: 'none' | 'running' | 'done' | 'cleared';
  readonly stale: boolean;
  readonly lastRun: { readonly scope: { readonly kind: 'page' | 'all' | 'branch'; readonly path?: string } } | null;
  readonly problems: readonly {
    readonly id: string;
    readonly page: string;
    readonly rule: string;
    readonly status: 'open' | 'outdated';
    readonly quote: { readonly exact: string };
  }[];
}

declare global {
  interface Window {
    __gitedit: GitEditWebGlobals;
  }
}
