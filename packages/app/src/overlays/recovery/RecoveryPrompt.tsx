import { useEffect } from 'react';
import { useObservable, useServices } from '../../services/context';
import { parseLocation, useLocation, type Route } from '../../router';
import { recoverySources } from './items';
import { openRecovery, resetRecovery, useRecoveryStore } from './store';
import './sources';

const REPOSITORY_SCREENS = new Set<Route['screen']>(['page', 'folder', 'changes', 'compare', 'history', 'merge']);

/**
 * Opens "Recover unsaved changes" by itself once after a repository opened with drafts that an earlier version of
 * GitEdit.md kept (NFR-05, D-28, D-36: nothing writes drafts any more). Waits until a repository screen shows and no
 * other overlay is open, so it never covers Welcome or Setup.
 */
export function RecoveryPrompt() {
  const services = useServices();
  const repo = useObservable(services.repositories.current);
  const repoId = repo?.id ?? null;
  const { route, overlay } = useLocation();
  const pending = useRecoveryStore((s) => s.promptPending);

  useEffect(() => {
    const s = useRecoveryStore.getState();
    if (s.owner === services && s.repoId === repoId) return;
    resetRecovery(services, repoId);
    if (!repoId) return;
    void Promise.all(recoverySources().map((src) => src.pending(services).catch(() => 0))).then((counts) => {
      const now = useRecoveryStore.getState();
      if (now.owner === services && now.repoId === repoId && counts.some((n) => n > 0)) useRecoveryStore.setState({ promptPending: true });
    });
  }, [services, repoId]);

  useEffect(() => {
    if (!pending) return;
    // Another effect of this commit may have moved on to another location: act on the next render, which sees it.
    const now = parseLocation(location.hash);
    if (now.overlay !== overlay || now.route.screen !== route.screen) return;
    if (overlay === 'recovery') {
      useRecoveryStore.setState({ promptPending: false });
      return;
    }
    if (overlay !== null || !REPOSITORY_SCREENS.has(route.screen)) return;
    useRecoveryStore.setState({ promptPending: false });
    openRecovery(undefined, { replace: true });
  }, [pending, overlay, route.screen]);

  return null;
}
