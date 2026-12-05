import type { AppServices, CheckScope } from '../../services/types';
import { useProblemsPanelStore } from './store';

/**
 * Opens or closes the Problems panel (settings `problemsPanel.open`, FR-CHECK-05). The whole object is written: the
 * mock's settings merge is shallow. `focus`: the panel takes the focus once it is on screen (opened from the status
 * bar, so keyboard users land in the list).
 */
export function setProblemsPanelOpen(services: AppServices, open: boolean, o: { readonly focus?: boolean } = {}): void {
  const current = services.settings.value.get().problemsPanel;
  if (open && o.focus) useProblemsPanelStore.getState().requestFocus();
  if (current.open === open) return;
  void services.settings.update({ problemsPanel: { ...current, open } });
}

/** Starts a run (FR-CHECK-01). Progress and the result reach the UI through `checks.state`; failures are toasts. */
export function startChecks(services: AppServices, scope: CheckScope): void {
  // The task list reports failures (error toast with Retry); a cancelled run is not an error.
  services.checks.run(scope).result.catch(() => undefined);
}

/** "Run again": the scope of the last run, widened to the pages that may be out of date (`ChecksState.rerunScope`). */
export function rerunChecks(services: AppServices): void {
  services.checks.rerun().result.catch(() => undefined);
}

/** The element the status-bar entry offers for the focus (the panel gives the focus back there when it closes). */
export const CHECKS_ENTRY_FOCUS_ATTR = 'data-checks-entry-focus';

/** Moves the focus to the status-bar checks entry (after the panel closes from its own Close button). */
export function focusChecksEntry(): void {
  document.querySelector<HTMLElement>(`[${CHECKS_ENTRY_FOCUS_ATTR}]`)?.focus();
}
