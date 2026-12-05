import { REPOSITORY_SCREENS, type Route } from '../../router';
import type { TreeSnapshot } from '../../services/types';

/**
 * Where Settings' Back goes (Settings board: "Back" returns to the page when a repository is open, else to Welcome).
 * The app records every route it shows outside Settings ({@link rememberRouteBeforeSettings}, App.tsx); Back returns
 * to the last one, unless it shows a repository that is no longer the open one. A module variable, not React state:
 * it has to outlive the Settings screen, and one renderer is one window.
 */
let last: { readonly route: Route; readonly repoId: string | null } | null = null;

/** Records the route on screen (any screen but Settings) and the repository open while it shows. */
export function rememberRouteBeforeSettings(route: Route, repoId: string | null): void {
  if (route.screen === 'settings') return;
  last = { route, repoId };
}

/**
 * The route Settings' Back opens: the remembered one when it is still valid (a repository screen needs the same
 * repository open); else `fallback` with a repository open (the page Settings was opened over is unknown, e.g. after
 * a reload: the most recent page, else the repository's first page, {@link repositoryHome}); else Welcome.
 */
export function settingsBackTarget(repoId: string | null, fallback: Route | null): Route {
  if (last && (!REPOSITORY_SCREENS.has(last.route.screen) || (repoId !== null && last.repoId === repoId))) return last.route;
  if (repoId !== null && fallback) return fallback;
  return { screen: 'welcome' };
}

/**
 * A page of the open repository to return to when no page is known (like opening the repository does): the docs
 * root's own page (README / index), else the first page of the tree in title order. `null` without pages.
 */
export function repositoryHome(tree: TreeSnapshot | null): Route | null {
  if (!tree) return null;
  const root = tree.nodes.get(tree.rootId);
  if (root?.pagePath) return { screen: 'page', path: root.pagePath };
  const seen = new Set<string>();
  const walk = (id: string): string | null => {
    if (seen.has(id)) return null;
    seen.add(id);
    const n = tree.nodes.get(id);
    if (!n) return null;
    if (n.pagePath && id !== tree.rootId) return n.pagePath;
    for (const c of n.children.title) {
      const hit = walk(c);
      if (hit) return hit;
    }
    return null;
  };
  const first = walk(tree.rootId);
  return first ? { screen: 'page', path: first } : null;
}

/** Tests: forget the remembered route. */
export function resetSettingsBackTarget(): void {
  last = null;
}
