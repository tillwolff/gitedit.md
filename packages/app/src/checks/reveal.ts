import { create } from 'zustand';
import { navigate, parseLocation, subscribeLocation } from '../router';
import { useProblemsPanelStore } from './panel/store';

/**
 * "Go to a problem" (FR-CHECK-06): the seam between the Problems panel (and the status bar, the tree, the editor card)
 * and the page screen. {@link revealProblem} opens the problem's page in the app-wide Read | Edit mode and records a
 * request; the page screen consumes it once the page is on screen: Edit and Source select the range, scroll it into
 * view and open the problem card; Read scrolls to the range and highlights it. Every call gets a new `nonce`, so
 * pressing the same problem twice reveals it twice. The Problems panel's selection follows every reveal.
 *
 * A request lives only while its page is on screen (or being opened for it): it is dropped when the location moves to
 * anything else before the page handled it, and when another repository opens. A later visit of the page (or of a page
 * at the same path in another repository) never reveals an old request.
 */
export interface RevealRequest {
  readonly problemId: string;
  /** Repo-relative page path. */
  readonly page: string;
  /** UTF-16 offsets into the page text at the time of the request (the problem's current, re-anchored range). */
  readonly from: number;
  readonly to: number;
  /** Open the problem card in Edit and Source (the panel and the tree do; F8 in the editor does it itself). */
  readonly openCard: boolean;
  /** `outdated` problems cannot be placed: the page opens at the top with a note instead. */
  readonly outdated: boolean;
  readonly nonce: number;
}

interface RevealState {
  readonly request: RevealRequest | null;
  /** The repository the request belongs to (`undefined`: not bound yet, see {@link forRepository}). */
  readonly repoId?: string | null;
  set(request: RevealRequest): void;
  /** Called by the page screen after handling `nonce`; a newer request is kept. */
  consume(nonce: number): void;
  /** Binds the store to the open repository: another one drops the request (no-op for the same one). */
  forRepository(repoId: string | null): void;
}

let nextNonce = 1;

export const useRevealStore = create<RevealState>()((set) => ({
  request: null,
  set: (request) => set({ request }),
  consume: (nonce) => set((s) => (s.request?.nonce === nonce ? { request: null } : s)),
  forRepository: (repoId) => set((s) => (s.repoId === repoId ? s : { repoId, request: s.repoId === undefined ? s.request : null })),
}));

/** Whether the location shows the page of `request` (its route, in any mode, with any overlay). */
function onPageOf(request: RevealRequest): boolean {
  const { route } = parseLocation(location.hash);
  return route.screen === 'page' && route.path === request.page;
}

// The user went elsewhere before the page handled the request (left while it loaded, a page that never settled):
// drop it, or the next visit of that page would reveal the old problem.
if (typeof window !== 'undefined')
  subscribeLocation(() => {
    const { request, consume } = useRevealStore.getState();
    if (request && !onPageOf(request)) consume(request.nonce);
  });

/**
 * Opens the problem's page (unless it is already on screen) and asks the page screen to reveal the range; the
 * Problems panel selects the problem and scrolls it into view (`follow`). `panelFocus`: the reveal comes from the
 * Problems list while it has the focus; when another screen opens for it (the panel is mounted again there), the
 * panel takes the focus back to the problem's row instead of leaving it on the document.
 */
export function revealProblem(
  p: { readonly id: string; readonly page: string; readonly from: number; readonly to: number; readonly status?: 'open' | 'outdated' },
  o: { readonly openCard?: boolean; readonly panelFocus?: boolean } = {},
): void {
  const request: RevealRequest = {
    problemId: p.id,
    page: p.page,
    from: p.from,
    to: p.to,
    openCard: o.openCard ?? true,
    outdated: p.status === 'outdated',
    nonce: nextNonce++,
  };
  useRevealStore.getState().set(request);
  useProblemsPanelStore.getState().follow(p);
  const { route } = parseLocation(location.hash);
  const onPage = route.screen === 'page' && route.path === p.page;
  if (onPage) return;
  // Every repository screen renders its own shell: from another screen the panel (and the focused row) is replaced.
  // The panel of the page screen takes the focus once it is there (asked for with the location change, so the panel
  // going away does not take the request with it).
  if (o.panelFocus && route.screen !== 'page') {
    const off = subscribeLocation(() => {
      off();
      if (onPageOf(request)) useProblemsPanelStore.getState().requestFocus();
    });
  }
  // Keep `source` when the page is already in Source; otherwise the app-wide mode applies (no `mode` in the route).
  navigate({ screen: 'page', path: p.page });
}
