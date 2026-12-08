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

/** D-28: the recovery dialog pulls in the diff views; it loads when it opens. */
const RecoveryDialog = lazy(() => import('./recovery/RecoveryDialog').then((m) => ({ default: m.RecoveryDialog })));

/**
 * PLACEHOLDER overlays (owners: app/overlays/*). One component per designed overlay board (QuickOpen, PageMenu, BranchMenu,
 * BranchPicker, CommitPicker and MergeStart live in their own files):
 * Branch menu, Branch picker, Page menu, Commit picker, Merge start. Each closes on Esc and on the scrim.
 * TODO: React Aria Menu/Dialog/ComboBox semantics, focus management, exact layout, keyboard navigation.
 */
export function OverlayHost() {
  const { overlay, route, overlayParams } = useLocation();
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
      return <DiagramEditorOverlay />;
    case 'diagram-view':
      return <DiagramViewerOverlay />;
    case 'unused-files':
      return <UnusedFiles key={overlayParams['folder'] ?? ''} folder={overlayParams['folder'] ?? null} onClose={() => setOverlay(null)} />;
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
