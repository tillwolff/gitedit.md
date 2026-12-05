import { create } from 'zustand';
import type { ProblemSeverity } from '../../services/types';
import { NO_SEVERITY_FILTER, problemRowKey, type CategoryFilter, type RunScope, type SeverityFilter } from './model';

/**
 * UI state of the Problems panel (FR-CHECK-05). Kept in a store, not in the panel, because every repository screen
 * renders its own `AppShell` (the panel remounts on screen changes). Whether the panel is open and its height are user
 * settings (`settings.problemsPanel`), not kept here. The problems themselves come from `services.checks.state`.
 */
export interface ProblemsPanelState {
  /** The repository the state belongs to; another repository starts over. */
  readonly repoId: string | null;
  readonly severities: SeverityFilter;
  /** All pages | This page (the page on screen). */
  readonly scope: 'all' | 'page';
  readonly category: CategoryFilter;
  /** Collapsed page groups (page paths). */
  readonly collapsed: ReadonlySet<string>;
  /**
   * The active problem, drawn selected: the one last opened from the list, revealed anywhere (`revealProblem`: the
   * panel, F8 in Read, the tree) or made active in the editor (F8 / Shift+F8, its card; {@link follow}).
   */
  readonly selectedId: string | null;
  /** Counts {@link follow} calls: the list scrolls the selected row into view for each new value (and on mount). */
  readonly followNonce: number;
  /** The row with the roving tab stop (`page:<path>` or `problem:<id>`). */
  readonly focusKey: string | null;
  /** What the split button's main half checks (its menu half shows and changes it). */
  readonly runScope: RunScope;
  /** Set when the panel was opened from the status bar: the panel takes the focus once it is on screen. */
  readonly focusRequest: number | null;
  toggleSeverity(s: ProblemSeverity): void;
  setScope(scope: 'all' | 'page'): void;
  setCategory(category: CategoryFilter): void;
  /** Collapses or expands a page group (toggles without `expanded`). */
  setGroupExpanded(page: string, expanded?: boolean): void;
  select(id: string | null): void;
  /**
   * The active problem changed (FR-CHECK-06): select it, move the list's tab stop to it, expand its page group and
   * scroll its row into view (a new {@link followNonce}).
   */
  follow(problem: { readonly id: string; readonly page: string }): void;
  setFocusKey(key: string | null): void;
  setRunScope(scope: RunScope): void;
  /** "Show all problems": every severity and every category (the page scope stays). */
  resetFilters(): void;
  /** Starts over when the open repository changes (no-op for the same one). */
  forRepository(repoId: string | null): void;
  requestFocus(): void;
  /** The panel took the focus (or will not). */
  consumeFocus(): void;
}

let focusNonce = 0;

const initial = () =>
  ({
    repoId: null,
    severities: NO_SEVERITY_FILTER,
    scope: 'all',
    category: 'all',
    collapsed: new Set<string>(),
    selectedId: null,
    followNonce: 0,
    focusKey: null,
    runScope: 'all',
    focusRequest: null,
  }) as const satisfies Partial<ProblemsPanelState>;

export const useProblemsPanelStore = create<ProblemsPanelState>()((set) => ({
  ...initial(),
  toggleSeverity: (s) => set((st) => ({ severities: { ...st.severities, [s]: !st.severities[s] } })),
  setScope: (scope) => set({ scope }),
  setCategory: (category) => set({ category }),
  setGroupExpanded: (page, expanded) =>
    set((st) => {
      const isCollapsed = st.collapsed.has(page);
      const collapse = expanded === undefined ? !isCollapsed : !expanded;
      if (collapse === isCollapsed) return st;
      const collapsed = new Set(st.collapsed);
      if (collapse) collapsed.add(page);
      else collapsed.delete(page);
      return { collapsed };
    }),
  select: (selectedId) => set({ selectedId }),
  follow: ({ id, page }) =>
    set((st) => {
      let collapsed = st.collapsed;
      if (collapsed.has(page)) {
        const next = new Set(collapsed);
        next.delete(page);
        collapsed = next;
      }
      return { selectedId: id, focusKey: problemRowKey(id), collapsed, followNonce: st.followNonce + 1 };
    }),
  setFocusKey: (focusKey) => set({ focusKey }),
  setRunScope: (runScope) => set({ runScope }),
  resetFilters: () => set({ severities: NO_SEVERITY_FILTER, category: 'all' }),
  // `followNonce` only grows: a mounted list compares it with the last one it scrolled for.
  forRepository: (repoId) =>
    set((st) => (st.repoId === repoId ? st : { ...initial(), runScope: st.runScope, focusRequest: st.focusRequest, followNonce: st.followNonce, repoId })),
  requestFocus: () => set({ focusRequest: ++focusNonce }),
  consumeFocus: () => set((st) => (st.focusRequest === null ? st : { focusRequest: null })),
}));

/** Back to the initial state (tests). */
export function resetProblemsPanelStore(): void {
  useProblemsPanelStore.setState(initial());
}
