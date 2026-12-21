import { useSyncExternalStore } from 'react';

/**
 * A tiny hash router (works on `app://`, the Vite dev server and in tests). One route per designed screen; overlays
 * (quick open, search, branch menu, branch picker, page menu, commit picker, merge start, tree context menu, diagram editor, diagram viewer) are part of the
 * URL as `overlay=…`, so every designed state has an address (gallery, e2e, deep links later FR-DIFF-13).
 *
 * Format: `#/<screen>?key=value&…`, e.g. `#/page?path=docs%2Fguides%2Fdeploy.md&mode=edit&overlay=page-menu`.
 */
export type ViewMode = 'read' | 'edit' | 'source';

/** The app-wide Read | Edit mode (`settings.pageMode`, FR-EDIT-01): every page opens in it. */
export type PageMode = 'read' | 'edit';

export type Overlay =
  | 'quick-open'
  | 'search'
  | 'branch-menu'
  | 'branch-picker'
  | 'page-menu'
  | 'commit-picker'
  | 'merge-start'
  | 'tree-menu'
  | 'diagram'
  | 'diagram-view'
  | 'recovery'
  /** "Unused files" (FR-ASSET-09); `o.folder` limits it to a folder (default: the docs root). */
  | 'unused-files';

export type Route =
  /** The start page; on the web app `dialog` is a dialog of its own open over it (WebStart, D-60). */
  | {
      readonly screen: 'welcome';
      readonly dialog?: WelcomeDialog;
      /** Sign in (WebSignIn board): the git host picked when it opens (default GitHub). */
      readonly host?: SignInHost;
      /** Remove from this browser (WebRemoveRepo board): the recent repository's id. */
      readonly repo?: string;
    }
  /** Setup ("Open repository · Step 2 of 2") for a folder without a docs root. */
  | { readonly screen: 'setup'; readonly absPath: string }
  /**
   * A page in the app-wide mode (`settings.pageMode`, FR-EDIT-01). `mode` is only set to ask for one: `source` shows
   * this page's Markdown source (in Edit); `read` / `edit` switch the app-wide mode, and the page screen then drops
   * them from the URL (deep links, the gallery, a new page opening in Edit).
   */
  | { readonly screen: 'page'; readonly path: string; readonly mode?: ViewMode; readonly anchor?: string }
  | { readonly screen: 'folder'; readonly path: string }
  /** A draw.io diagram file opened from the tree (FR-DIO-01, FR-DIO-06): the diagram viewer. */
  | { readonly screen: 'diagram'; readonly path: string }
  /**
   * Any other file that is not a page, read-only (FR-ASSET-12, D-40): PDF, Word, Excel, PowerPoint, images, media,
   * tables, code and text. `rev` shows that version (a commit sha, `HEAD`); without it the working tree.
   */
  | { readonly screen: 'file'; readonly path: string; readonly rev?: string }
  | { readonly screen: 'changes'; readonly group?: string; readonly path?: string }
  | { readonly screen: 'compare'; readonly base?: string; readonly compare?: string; readonly path?: string; readonly scope?: string }
  | { readonly screen: 'history'; readonly path: string; readonly sha?: string }
  | { readonly screen: 'merge'; readonly path?: string }
  /** The git graph of every branch (FR-GIT-16); `sha` selects a commit, `wip` the uncommitted changes. */
  | { readonly screen: 'graph'; readonly sha?: string }
  /** One commit's changes from the git graph (FR-GIT-17): `path` is the file on screen (default: the first). */
  | { readonly screen: 'commit'; readonly sha: string; readonly path?: string }
  /**
   * Settings (Settings board, REQUIREMENTS §12 user layer): `section` is the section on screen (default Appearance),
   * `dialog` a dialog open over its section ("Add language…", "Edit words…" of Spelling; "AI activity" of AI), `tab`
   * the AI section's tab (Chat in GitEdit or Your AI tools, FR-AI-29, FR-AI-36).
   */
  | { readonly screen: 'settings'; readonly section?: SettingsSection; readonly dialog?: SettingsDialog; readonly tab?: SettingsAiTab }
  | { readonly screen: 'gallery'; readonly section?: string };

/** The sections of the Settings screen, in the order of its section list (Settings board). */
export const SETTINGS_SECTIONS = ['appearance', 'editing', 'spelling', 'checks', 'changes', 'diagrams', 'git', 'accounts', 'ai', 'updates', 'version'] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** Dialogs of the Settings screen that have an address: "Add a spelling language", "My dictionary" (Spelling), "AI activity" (AI). */
export const SETTINGS_DIALOGS = ['add-language', 'words', 'ai-activity'] as const;
export type SettingsDialog = (typeof SETTINGS_DIALOGS)[number];

/**
 * Dialogs of the web app's start page that have an address: Open repository (WebOpenRepo board), How this works
 * (WebHowItWorks board), Sign in to your git host (WebSignIn board, with the host in `host`).
 */
export const WELCOME_DIALOGS = ['open-repository', 'how-it-works', 'sign-in', 'remove-repository'] as const;
export type WelcomeDialog = (typeof WELCOME_DIALOGS)[number];

/** The git hosts of the web app's Sign in dialog, in its order (WebSignIn board); `other` is a self-hosted server. */
export const SIGN_IN_HOSTS = ['github', 'gitlab', 'bitbucket', 'azure', 'codeberg', 'other'] as const;
export type SignInHost = (typeof SIGN_IN_HOSTS)[number];

/** The tabs of Settings > AI. */
export const SETTINGS_AI_TABS = ['chat', 'mcp'] as const;
export type SettingsAiTab = (typeof SETTINGS_AI_TABS)[number];

/** The section a Settings dialog belongs to (it shows over that section). */
export function sectionOfDialog(dialog: SettingsDialog): SettingsSection {
  return dialog === 'ai-activity' ? 'ai' : 'spelling';
}

/** Screens that show a repository: they need one open (App.tsx goes to Welcome without one). */
export const REPOSITORY_SCREENS: ReadonlySet<Route['screen']> = new Set<Route['screen']>([
  'page',
  'folder',
  'diagram',
  'file',
  'changes',
  'compare',
  'history',
  'merge',
  'graph',
  'commit',
]);

export interface Location {
  readonly route: Route;
  readonly overlay: Overlay | null;
  /** Extra overlay parameters (`side=base` for the commit picker, `target=docs/x.md` for the tree menu). */
  readonly overlayParams: Readonly<Record<string, string>>;
}

const SCREENS = new Set([
  'welcome',
  'setup',
  'page',
  'folder',
  'diagram',
  'file',
  'changes',
  'compare',
  'history',
  'merge',
  'graph',
  'commit',
  'settings',
  'gallery',
]);
const OVERLAYS = new Set<Overlay>([
  'quick-open',
  'search',
  'branch-menu',
  'branch-picker',
  'page-menu',
  'commit-picker',
  'merge-start',
  'tree-menu',
  'diagram',
  'diagram-view',
  'recovery',
  'unused-files',
]);

export function parseLocation(hash: string): Location {
  const raw = hash.replace(/^#\/?/, '');
  const [name = '', query = ''] = raw.split('?');
  const params = new URLSearchParams(query);
  const get = (k: string) => params.get(k) ?? undefined;
  const overlayRaw = params.get('overlay');
  const overlay = overlayRaw && OVERLAYS.has(overlayRaw as Overlay) ? (overlayRaw as Overlay) : null;
  const overlayParams: Record<string, string> = {};
  for (const [k, v] of params) if (k.startsWith('o.')) overlayParams[k.slice(2)] = v;
  const screen = SCREENS.has(name) ? name : 'welcome';
  let route: Route;
  switch (screen) {
    case 'setup':
      route = { screen, absPath: get('path') ?? '' };
      break;
    case 'page': {
      const mode = get('mode');
      const anchor = get('anchor');
      route = { screen, path: get('path') ?? '', ...(mode === 'read' || mode === 'edit' || mode === 'source' ? { mode } : {}), ...(anchor ? { anchor } : {}) };
      break;
    }
    case 'folder':
    case 'diagram':
      route = { screen, path: get('path') ?? '' };
      break;
    case 'file':
      route = { screen, path: get('path') ?? '', ...opt('rev', get('rev')) };
      break;
    case 'changes':
      route = { screen, ...opt('group', get('group')), ...opt('path', get('path')) };
      break;
    case 'compare':
      route = { screen, ...opt('base', get('base')), ...opt('compare', get('compare')), ...opt('path', get('path')), ...opt('scope', get('scope')) };
      break;
    case 'history':
      route = { screen, path: get('path') ?? '', ...opt('sha', get('sha')) };
      break;
    case 'merge':
      route = { screen, ...opt('path', get('path')) };
      break;
    case 'graph':
      route = { screen, ...opt('sha', get('sha')) };
      break;
    case 'commit':
      route = { screen, sha: get('sha') ?? '', ...opt('path', get('path')) };
      break;
    case 'gallery':
      route = { screen, ...opt('section', get('section')) };
      break;
    case 'settings':
      route = {
        screen,
        ...oneOf('section', get('section'), SETTINGS_SECTIONS),
        ...oneOf('dialog', get('dialog'), SETTINGS_DIALOGS),
        ...oneOf('tab', get('tab'), SETTINGS_AI_TABS),
      };
      break;
    default:
      route = {
        screen: 'welcome',
        ...(name === 'welcome' ? oneOf('dialog', get('dialog'), WELCOME_DIALOGS) : {}),
        ...(name === 'welcome' && get('dialog') === 'sign-in' ? oneOf('host', get('host'), SIGN_IN_HOSTS) : {}),
        ...(name === 'welcome' && get('dialog') === 'remove-repository' ? opt('repo', get('repo')) : {}),
      };
  }
  return { route, overlay, overlayParams };
}

function opt<K extends string>(k: K, v: string | undefined): Partial<Record<K, string>> {
  return v === undefined ? {} : ({ [k]: v } as Record<K, string>);
}

/** `{ [k]: v }` when `v` is one of `values`; unknown values are dropped like unknown params. */
function oneOf<K extends string, V extends string>(k: K, v: string | undefined, values: readonly V[]): Partial<Record<K, V>> {
  return v !== undefined && (values as readonly string[]).includes(v) ? ({ [k]: v } as Record<K, V>) : {};
}

export function formatLocation(loc: { route: Route; overlay?: Overlay | null; overlayParams?: Readonly<Record<string, string>> }): string {
  const { screen, ...rest } = loc.route as Route & Record<string, string | undefined>;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(rest)) {
    if (v === undefined) continue;
    params.set(k === 'absPath' ? 'path' : k, String(v));
  }
  if (loc.overlay) params.set('overlay', loc.overlay);
  for (const [k, v] of Object.entries(loc.overlayParams ?? {})) params.set(`o.${k}`, v);
  const q = params.toString();
  return `#/${screen}${q ? `?${q}` : ''}`;
}

// --- browser binding ----------------------------------------------------------------------------------------------

const listeners = new Set<() => void>();
let cachedHash: string | null = null;
let cachedLocation: Location = parseLocation('');

function currentHash(): string {
  return typeof location === 'undefined' ? '' : location.hash;
}

function snapshot(): Location {
  const h = currentHash();
  if (h !== cachedHash) {
    cachedHash = h;
    cachedLocation = parseLocation(h);
  }
  return cachedLocation;
}

if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => {
    for (const l of listeners) l();
  });
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/**
 * Calls `l` after every change of the location (a new hash, or a navigation that replaced it); read the location with
 * `parseLocation(location.hash)`. Returns the unsubscribe function.
 */
export function subscribeLocation(l: () => void): () => void {
  return subscribe(l);
}

export function useLocation(): Location {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The current location, outside React (flows that navigate after async work). */
export function currentLocation(): Location {
  return snapshot();
}

/** Navigates to a route (keeps no overlay unless given). `replace` avoids a history entry (overlays closing). */
export function navigate(route: Route, o: { overlay?: Overlay | null; overlayParams?: Record<string, string>; replace?: boolean } = {}): void {
  const hash = formatLocation({ route, overlay: o.overlay ?? null, overlayParams: o.overlayParams ?? {} });
  if (o.replace) history.replaceState(null, '', hash);
  else location.hash = hash;
  if (o.replace) for (const l of listeners) l();
}

/** Opens or closes an overlay on top of the current route (`replace`: no history entry; closing never adds one). */
export function setOverlay(overlay: Overlay | null, overlayParams: Record<string, string> = {}, o: { replace?: boolean } = {}): void {
  const { route } = snapshot();
  navigate(route, { overlay, overlayParams, replace: overlay === null || o.replace === true });
}

/** Replaces the current route, keeping its overlay (no history entry). */
export function replaceRoute(route: Route): void {
  const { overlay, overlayParams } = snapshot();
  navigate(route, { overlay, overlayParams: { ...overlayParams }, replace: true });
}

/** Route of a repository path: a page (in the app-wide mode), or the index of a plain folder. */
export function routeForPath(path: string, kind: 'page' | 'folder' = 'page'): Route {
  return kind === 'folder' ? { screen: 'folder', path } : { screen: 'page', path };
}
