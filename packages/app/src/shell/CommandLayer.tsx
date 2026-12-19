import { useEffect, useRef } from 'react';
import { useObservable, useServices } from '../services/context';
import { navigate, setOverlay, useLocation, type Overlay } from '../router';
import { commands as defaultRegistry, installKeyboardShortcuts, type CommandRegistry, type CommandSpec } from './commands';

/**
 * Registers a command for as long as the component is mounted (FR-UX-01 registry, FR-EDIT-18). `run` and `enabled`
 * always see the latest render's values, so closures over props and state are fine; the registration itself only
 * changes when the id or the key bindings change.
 *
 * ```tsx
 * useCommand({ id: 'page.history', title: 'Page history', keys: ['Mod+Y'], enabled: () => page !== null, run: () => openHistory() });
 * ```
 */
export function useCommand(spec: CommandSpec, registry: CommandRegistry = defaultRegistry): void {
  const latest = useRef(spec);
  useEffect(() => {
    latest.current = spec;
  });
  const keys = spec.keys?.join(' ') ?? '';
  const { id, title, priority, inEditable, hidden } = spec;
  useEffect(() => {
    const live: CommandSpec = {
      id,
      title,
      ...(keys ? { keys: keys.split(' ') } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(inEditable !== undefined ? { inEditable } : {}),
      ...(hidden !== undefined ? { hidden } : {}),
      enabled: () => latest.current.enabled?.() ?? true,
      run: () => latest.current.run(),
    };
    const reg = registry.register(live);
    return () => reg.dispose();
  }, [registry, id, title, keys, priority, inEditable, hidden]);
}

/** Overlays that are modal dialogs: the shell behind them is `inert` and `aria-hidden` (QuickOpen.md §2). */
export const MODAL_OVERLAYS: ReadonlySet<Overlay> = new Set<Overlay>([
  'quick-open',
  'search',
  'branch-picker',
  'merge-start',
  'commit-picker',
  'diagram',
  'diagram-view',
]);

/**
 * The global keyboard layer, mounted once by `App` (owner: app/shell):
 * - one window `keydown` listener dispatching to the {@link commands} registry;
 * - built-in commands: `Mod+P` quick open, `Mod+B` open branch (BranchPicker), `Escape` closes the open overlay, and
 *   fallbacks that swallow the browser's own `Mod+S` (save page) and `Mod+P` (print) when no command takes them;
 * - focus return: when an overlay closes and focus was lost, focus goes back to where it was before the overlay
 *   opened (QuickOpen.md "focus returns to where it was", PageMenu.md "returns focus to the ⋯ button"), else to the
 *   overlay's trigger (`[data-overlay-anchor="<overlay>"]`);
 *
 * Screens add their own commands with {@link useCommand} (PageScreen: `page.write` Mod+S, `page.toggleSource` Mod+/).
 */
export function CommandLayer({ registry = defaultRegistry }: { readonly registry?: CommandRegistry }) {
  const services = useServices();
  const repo = useObservable(services.repositories.current);
  const { overlay } = useLocation();
  const os = services.app.info.os;

  useEffect(() => {
    const d = installKeyboardShortcuts(window, os, registry);
    return () => d.dispose();
  }, [os, registry]);

  useCommand({ id: 'app.quickOpen', title: 'Quick open', keys: ['Mod+P'], enabled: () => repo !== null, run: () => setOverlay('quick-open') }, registry);
  useCommand({ id: 'app.search', title: 'Search page text', keys: ['Mod+Shift+F'], enabled: () => repo !== null, run: () => setOverlay('search') }, registry);
  useCommand({ id: 'git.openBranch', title: 'Open branch…', keys: ['Mod+B'], enabled: () => repo !== null, run: () => setOverlay('branch-picker') }, registry);
  useCommand(
    { id: 'git.deleteBranch', title: 'Delete branch…', enabled: () => repo !== null, run: () => setOverlay('branch-picker', { mode: 'delete' }) },
    registry,
  );
  useCommand({ id: 'git.graph', title: 'Open git graph', enabled: () => repo !== null, run: () => navigate({ screen: 'graph' }) }, registry);
  // Finding unused files is for deleting them: not in a read-only repository (the web app's, D-60).
  useCommand(
    { id: 'app.findUnusedFiles', title: 'Find unused files', enabled: () => repo !== null && !repo.readOnlyReason, run: () => setOverlay('unused-files') },
    registry,
  );
  // The diagram editor closes itself (it writes what is pending first).
  useCommand(
    {
      id: 'app.closeOverlay',
      title: 'Close',
      keys: ['Escape'],
      priority: 100,
      hidden: true,
      enabled: () => overlay !== null && overlay !== 'diagram',
      run: () => setOverlay(null),
    },
    registry,
  );
  // Never let the browser's "Save page as" or print dialog open (desktop shell has no use for them).
  useCommand({ id: 'app.swallowBrowserKeys', title: 'Nothing', keys: ['Mod+S', 'Mod+P'], priority: -100, hidden: true, run: () => {} }, registry);

  useFocusReturn(overlay);

  return null;
}

/** Restores focus after an overlay closes when the overlay took it with it. */
function useFocusReturn(overlay: Overlay | null): void {
  const lastOutside = useRef<HTMLElement | null>(null);
  const previous = useRef<Overlay | null>(overlay);

  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest?.('[data-testid="app-shell"]')) lastOutside.current = el;
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, []);

  useEffect(() => {
    const was = previous.current;
    previous.current = overlay;
    if (!was || overlay !== null) return;
    const lost = () => {
      const active = document.activeElement;
      return !active || active === document.body || !active.isConnected;
    };
    const restore = () => {
      if (!lost()) return;
      const target = lastOutside.current?.isConnected ? lastOutside.current : document.querySelector<HTMLElement>(`[data-overlay-anchor="${was}"]`);
      target?.focus({ preventScroll: true });
    };
    const id = setTimeout(restore, 0);
    return () => clearTimeout(id);
  }, [overlay]);
}
