import { lazy, Suspense, useEffect } from 'react';
import { ServicesProvider, useObservable, useServices } from './services/context';
import type { AppServices } from './services/types';
import { navigate, REPOSITORY_SCREENS, useLocation } from './router';
import { WelcomeScreen } from './screens/welcome/WelcomeScreen';
import { OverlayHost } from './overlays/OverlayHost';
import { RecoveryPrompt } from './overlays/recovery/RecoveryPrompt';
import { StructureHost } from './dialogs/structure/StructureHost';
import { BranchDialogHost } from './dialogs/branch/BranchDialogHost';
import { CommandLayer } from './shell/CommandLayer';
import { AppearanceSync } from './shell/Appearance';
import { DiagramEditorPreload } from './diagrams/DiagramEditorPreload';
import { WindowControls } from './shell/WindowControls';
import { rememberRouteBeforeSettings } from './screens/settings/backTarget';
import { McpApprovalHost } from './ai/mcp';
import { WebUpdatePrompt } from './web/UpdatePrompt';
import { WebStart } from './web/WebStart';

/**
 * Screens other than Welcome are split into their own chunks: the editor (ProseMirror, md-bridge), CodeMirror and the
 * diff views, the mock services and the design gallery are not needed to show the first screen. The Page screen, the
 * usual next step, is fetched once the app is idle (`preloadPageScreen`).
 */
const loadPageScreen = () => import('./screens/page/PageScreen');
const PageScreen = lazy(() => loadPageScreen().then((m) => ({ default: m.PageScreen })));
const SetupScreen = lazy(() => import('./screens/setup/SetupScreen').then((m) => ({ default: m.SetupScreen })));
const FolderScreen = lazy(() => import('./screens/folder/FolderScreen').then((m) => ({ default: m.FolderScreen })));
const DiagramScreen = lazy(() => import('./screens/diagram/DiagramScreen').then((m) => ({ default: m.DiagramScreen })));
const FileScreen = lazy(() => import('./screens/file/FileScreen').then((m) => ({ default: m.FileScreen })));
const ChangesScreen = lazy(() => import('./screens/changes/ChangesScreen').then((m) => ({ default: m.ChangesScreen })));
const CompareScreen = lazy(() => import('./screens/compare/CompareScreen').then((m) => ({ default: m.CompareScreen })));
const HistoryScreen = lazy(() => import('./screens/history/HistoryScreen').then((m) => ({ default: m.HistoryScreen })));
const MergeScreen = lazy(() => import('./screens/merge/MergeScreen').then((m) => ({ default: m.MergeScreen })));
const GraphScreen = lazy(() => import('./screens/graph/GraphScreen').then((m) => ({ default: m.GraphScreen })));
const CommitScreen = lazy(() => import('./screens/graph/CommitScreen').then((m) => ({ default: m.CommitScreen })));
const SettingsScreen = lazy(() => import('./screens/settings/SettingsScreen').then((m) => ({ default: m.SettingsScreen })));
const GalleryScreen = lazy(() => import('./gallery/GalleryScreen').then((m) => ({ default: m.GalleryScreen })));

/** Fetches the Page screen's chunk when the main thread is idle, so opening a page does not wait for the download. */
function preloadPageScreen(): () => void {
  const run = () => void loadPageScreen().catch(() => {});
  if (typeof requestIdleCallback === 'function') {
    const id = requestIdleCallback(run, { timeout: 2000 });
    return () => cancelIdleCallback(id);
  }
  const t = setTimeout(run, 200);
  return () => clearTimeout(t);
}

/**
 * The one shared app (D-04). Services are injected; the desktop shell and dev:web pass different implementations.
 * `gallery`: whether `#/gallery` (every designed state, on the mock services' sample data) opens; the web app turns it
 * off, so its public site has no page of made-up data (F58 security review, round 3 hardening). Off, the address
 * leads to the start page.
 */
export function App({ services, gallery = true }: { readonly services: AppServices; readonly gallery?: boolean }) {
  return (
    <ServicesProvider services={services}>
      <AppearanceSync />
      <CommandLayer />
      <Suspense fallback={null}>
        <Screens gallery={gallery} />
      </Suspense>
      <WindowControls />
      <OverlayHost />
      <DiagramEditorPreload />
      <RecoveryPrompt />
      <StructureHost />
      <BranchDialogHost />
      <McpApprovalHost />
      <WebUpdatePrompt />
    </ServicesProvider>
  );
}

function Screens({ gallery }: { readonly gallery: boolean }) {
  const services = useServices();
  const repo = useObservable(services.repositories.current);
  const { route } = useLocation();
  const noGallery = route.screen === 'gallery' && !gallery;

  useEffect(() => {
    if (noGallery) navigate({ screen: 'welcome' }, { replace: true });
  }, [noGallery]);

  useEffect(() => {
    if (REPOSITORY_SCREENS.has(route.screen) && !repo) navigate({ screen: 'welcome' }, { replace: true });
  }, [route.screen, repo]);
  // Settings' Back returns to the screen it was opened from (Settings board).
  useEffect(() => {
    if (route.screen !== 'settings') rememberRouteBeforeSettings(route, repo?.id ?? null);
  }, [route, repo]);
  useEffect(preloadPageScreen, []);
  // FR-AI-21: what is on screen, for the AI's app context; the page screen reports its page and selection itself.
  useEffect(() => {
    if (route.screen === 'page') return;
    const t = setTimeout(() => {
      services.ai.reportScreen({
        screen: route.screen,
        ...(route.screen === 'compare' && route.base && route.compare
          ? { compare: { base: route.base, compare: route.compare, path: route.path ?? null } }
          : {}),
        ...(route.screen === 'history' ? { history: { path: route.path, revision: route.sha ?? null } } : {}),
      });
    }, 150);
    return () => clearTimeout(t);
  }, [services, route]);
  // Global shortcuts (Ctrl/⌘ P quick open, Ctrl/⌘ B branch picker, Escape) live in shell/CommandLayer.

  if (REPOSITORY_SCREENS.has(route.screen) && !repo) return null;
  switch (route.screen) {
    case 'welcome':
      // The web app's start page (WebStart board, D-60) instead of Welcome.
      return services.app.info.shell === 'web' ? <WebStart /> : <WelcomeScreen />;
    case 'setup':
      return <SetupScreen absPath={route.absPath} />;
    case 'page':
      return <PageScreen path={route.path} mode={route.mode} />;
    case 'folder':
      return <FolderScreen path={route.path} />;
    case 'diagram':
      return <DiagramScreen key={route.path} path={route.path} />;
    case 'file':
      return <FileScreen key={`${route.path}@${route.rev ?? ''}`} path={route.path} rev={route.rev ?? null} />;
    case 'changes':
      return <ChangesScreen />;
    case 'compare':
      return (
        <CompareScreen
          {...(route.base ? { base: route.base } : {})}
          {...(route.compare ? { compare: route.compare } : {})}
          {...(route.scope ? { scope: route.scope } : {})}
        />
      );
    case 'history':
      return <HistoryScreen path={route.path} {...(route.sha ? { sha: route.sha } : {})} />;
    case 'merge':
      return <MergeScreen {...(route.path ? { path: route.path } : {})} />;
    case 'graph':
      return <GraphScreen {...(route.sha ? { sha: route.sha } : {})} />;
    case 'commit':
      return <CommitScreen sha={route.sha} {...(route.path ? { path: route.path } : {})} />;
    case 'settings':
      return <SettingsScreen section={route.section ?? null} dialog={route.dialog ?? null} tab={route.tab ?? null} />;
    case 'gallery':
      return gallery ? <GalleryScreen {...(route.section ? { section: route.section } : {})} /> : null;
  }
}
