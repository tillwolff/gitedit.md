import { lazy, Suspense, useEffect } from 'react';
import { setOverlay, useLocation } from '../router';
import { QuickOpen } from './QuickOpen';
import { Search } from './Search';
import { PageMenu } from './PageMenu';
import { BranchMenu } from './BranchMenu';
import { BranchPicker } from './BranchPicker';
import { CommitPicker } from './CommitPicker';
import { MergeStart } from './MergeStart';
import { DiagramEditorOverlay } from './DiagramEditor';
import { DiagramViewerOverlay } from './DiagramViewer';
import { UnusedFiles } from './UnusedFiles';
import { useRepositoryReadOnly } from '../services/readOnly';

/** D-28: the recovery dialog pulls in the diff views; it loads when it opens. */
const RecoveryDialog = lazy(() => import('./recovery/RecoveryDialog').then((m) => ({ default: m.RecoveryDialog })));

/**
 * Shows the overlay the URL names (`overlay=`, its `o.*` params): each overlay lives in a file of its own in this folder
 * (T24), this host only picks it. Escape closes every overlay but the diagram editor and the recovery dialog, which
 * handle it themselves. In a read-only repository (the web app's, D-60) the diagram editor and the unused files (which
 * deletes them) do not open, even from a URL.
 */
export function OverlayHost() {
  const { overlay, route, overlayParams } = useLocation();
  const readOnly = useRepositoryReadOnly() !== null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The diagram editor and the recovery dialog handle Escape themselves (they confirm or keep state first).
      if (e.key === 'Escape' && overlay && overlay !== 'diagram' && overlay !== 'recovery') setOverlay(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [overlay]);
  switch (overlay) {
    case 'quick-open':
      return (
        <QuickOpen
          currentPage={route.screen === 'page' ? route.path : null}
          {...(route.screen === 'page' && route.mode ? { currentMode: route.mode } : {})}
          onClose={() => setOverlay(null)}
        />
      );
    case 'search':
      return (
        <Search
          // A new `o.q` (quick open's hand-over while search is open) starts over with that query.
          key={overlayParams['q'] ?? ''}
          currentPage={route.screen === 'page' ? route.path : null}
          {...(route.screen === 'page' && route.mode ? { currentMode: route.mode } : {})}
          {...(overlayParams['q'] ? { initialQuery: overlayParams['q'] } : {})}
          onClose={() => setOverlay(null)}
        />
      );
    case 'branch-menu':
      return <BranchMenu />;
    case 'branch-picker':
      return (
        <BranchPicker
          {...(overlayParams['mode'] === 'delete' ? { mode: 'delete' as const } : {})}
          onClose={() => setOverlay(null)}
          onCancel={() => setOverlay(overlayParams['from'] === 'menu' ? 'branch-menu' : null)}
        />
      );
    case 'page-menu':
      return route.screen === 'page' ? <PageMenu path={route.path} /> : null;
    case 'commit-picker':
      return <CommitPicker side={overlayParams['side'] === 'compare' ? 'compare' : 'base'} onClose={() => setOverlay(null)} />;
    case 'merge-start':
      return <MergeStart />;
    case 'diagram':
      return readOnly ? null : <DiagramEditorOverlay />;
    case 'diagram-view':
      return <DiagramViewerOverlay />;
    case 'unused-files':
      return readOnly ? null : <UnusedFiles key={overlayParams['folder'] ?? ''} folder={overlayParams['folder'] ?? null} onClose={() => setOverlay(null)} />;
    case 'recovery':
      return (
        <Suspense fallback={null}>
          <RecoveryDialog />
        </Suspense>
      );
    default:
      return null;
  }
}
