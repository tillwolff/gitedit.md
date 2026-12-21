import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import { Banner, Button, IconButton, ModePill, SegmentedControl, ToggleButton } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import type { AppServices, EditSessionState, Observable, PageEditSession, PageView, RenderResult, RepoPath } from '../../services/types';
import { currentLocation, navigate, replaceRoute, setOverlay, useLocation, type PageMode, type Route, type ViewMode } from '../../router';
import { useUiStore } from '../../store';
import { AppShell, HeaderDivider, PageHeader } from '../../shell/AppShell';
import { useCommand } from '../../shell/CommandLayer';
import type { PageModeView, PagePosition } from '../../shell/pageModes';
import { Breadcrumb } from '../../components/Breadcrumb';
import { ReadLayout } from './read/ReadView';
import { PlainDiagramsBanner } from '../../diagrams/PlainDiagramsBanner';
import { DemoBanner } from '../../web/DemoBanner';
import { StorageFullBanner } from '../../web/StorageNotice';
import { UnpushedBanner } from '../../web/UnpushedBanner';
import { plainDiagramRefs } from '../../diagrams/plainDiagrams';
import { EditView } from './edit/EditView';
import { SourceView } from './source/SourceView';
import { revealProblem, useRevealStore, type RevealRequest } from '../../checks/reveal';
import { isShownInEditor, stepProblem } from './problems';
import type { ReadReveal } from './read/readReveal';
import { readArticle, readSelectionIn, sourceRangeOf } from './read/readSelection';
import { ChatPanel } from '../../ai/ChatPanel';
import { AgentHeaderButton, useAgentCommand } from '../../ai/entry';
import { AgentSelectionPopover } from '../../ai/AgentSelection';
import { AddToChatMenu } from '../../ai/AddToChatMenu';
import { useAiUiStore } from '../../ai/store';
import { docsRelative } from '../../tree/model';
import { DiskConflictDialog } from './DiskConflictDialog';

/**
 * The page screen: Read (Main board), Edit (WYSIWYG, Edit board) and Source (Source board) of one page. FR-EDIT-01,
 * FR-EDIT-15, FR-MD-03, FR-MD-07, FR-MD-10, FR-TREE-02, FR-TREE-13, FR-REPO-09, FR-GIT-08, D-36.
 *
 * Read | Edit is one app-wide mode (`settings.pageMode`), not a property of the page: the header's switch changes it for
 * every page, so after Edit the user goes on editing page after page until they switch back to Read. Source is this
 * page's view inside Edit (`mode=source` in the URL). A `read` / `edit` asked for in the URL (deep links, the gallery,
 * a new page) becomes the app-wide mode and is then dropped from the URL.
 *
 * Owns the page header (breadcrumb, "Markdown source" pill, Read | Edit switch, history / Split, page menu), the notices
 * under it (a write that failed, the file deleted on disk, open errors, read-only), the Two versions window when edits
 * not written yet and a change made outside GitEdit.md changed the same words (D-37), the shared edit session (see `shell/pageModes.ts`; it writes every change to the working tree
 * shortly after it is made, D-36: there is no Save), the `page.*` commands (Mod+S writes now, Mod+/ source) and the
 * status-bar inputs (save state, cursor, EOL/encoding). Read mode renders `ReadLayout` from the page view; while the
 * page has an edit session, Read renders its text, which the file gets with the next write (D-36: Read never waits for
 * a write, and never shows the page without the last edits). Edit and Source mount the views in
 * {@link PAGE_MODE_VIEWS}.
 *
 * "Go to problem" (FR-CHECK-06, `checks/reveal.ts`): a request for this page is handled by the mode on screen (Read
 * highlights the range, Edit and Source select it and open the problem card); an outdated problem opens the page at
 * the top with a note, in every mode.
 *
 * The shell (page tree, status bar) stays mounted from page to page; only the page content is keyed by its path, so
 * opening another page re-renders the main column instead of rebuilding the tree (most of a page switch's time).
 */
export function PageScreen(props: { readonly path: RepoPath; readonly mode?: ViewMode | undefined; readonly anchor?: string }) {
  return (
    <AppShell>
      <PageContent key={props.path} {...props} />
    </AppShell>
  );
}

function PageContent({
  path,
  mode: requested,
  anchor: anchorProp,
}: {
  readonly path: RepoPath;
  /** The mode the URL asks for; without one the page shows in the app-wide mode. */
  readonly mode?: ViewMode | undefined;
  readonly anchor?: string;
}) {
  const services = useServices();
  const isWeb = services.app.info.shell === 'web';
  const { route, overlay } = useLocation();
  const anchor = anchorProp ?? (route.screen === 'page' && route.path === path ? route.anchor : undefined);
  // The open session's text, outside React state (no re-render per keystroke); its version tells Read whether the page
  // view still shows it.
  const [tracker] = useState(createTextTracker);
  // Read renders the page view. While Edit or Source has the page, the editor's own writes (every change, D-36) do not
  // re-read and re-render it; Read reads it again when it comes back.
  const shownMode = useRef<ViewMode>('read');
  const staleView = useRef(false);
  const page = useQuery(
    async (signal): Promise<ReadPageView> => {
      // The services render an open page from its text (D-36): the view shows the text of this version (or a later one).
      const textVersion = tracker.version();
      return { ...(await services.pages.view(path, { signal })), textVersion };
    },
    [path],
    (i) => {
      if (i.scope !== 'page' || i.path !== path) return false;
      if (shownMode.current === 'read') return true;
      staleView.current = true;
      return false;
    },
  );
  const settings = useObservable(services.settings.value);
  // FR-EDIT-01: Read | Edit is app-wide; the URL asks for a mode only on purpose (Source, deep links, a new page).
  const mode: ViewMode = requested ?? settings.pageMode;
  const view = page.status === 'ready' ? page.value : null;
  const readOnly = view?.readOnlyReason ?? null;
  const editor = useEditSession(services, path, view !== null && readOnly === null && mode !== 'read', tracker);
  // Only what the page shows: the write bookkeeping (`writing`, `lastWrittenAt`) re-renders the status bar's reporter
  // below, not the page (it changes on the typing path).
  const sessionState = editor.session?.state ?? NO_STATE;
  // R3-15, #186: a page the Markdown parser must not be given (longer, deeper nested or slower than its limits) is
  // never shown in the visual editor: Edit shows it in Source, Read as its text.
  const sessionTooComplex = useSelected(sessionState, (s) => s?.tooComplex ?? null);
  // A page whose editor cannot open shows Read under the error notice; the app stays in Edit.
  const allowedMode: ViewMode = readOnly !== null || (editor.error !== null && mode !== 'read') ? 'read' : mode;
  const effectiveMode: ViewMode = allowedMode === 'edit' && sessionTooComplex !== null ? 'source' : allowedMode;
  const tooComplex = effectiveMode === 'read' ? (view?.tooComplex ?? null) : sessionTooComplex;
  const writeFailure = useSelected(sessionState, (s) => s?.error ?? null);
  const deletedOnDisk = useSelected(sessionState, (s) => s?.deleted === true);
  const conflict = useSelected(sessionState, (s) => s?.conflict ?? null);
  const refreshPage = page.refresh;
  useEffect(() => {
    shownMode.current = effectiveMode;
    if (effectiveMode === 'read' && staleView.current) {
      staleView.current = false;
      refreshPage();
    }
  }, [effectiveMode, refreshPage]);

  // FR-EDIT-01: what is on screen now (reported by the active mode), and where the next mode should go.
  const position = useRef<PagePosition | null>(null);
  const [target, setTarget] = useState<PagePosition | null>(() => (anchor ? { anchor } : null));
  const [seenAnchor, setSeenAnchor] = useState(anchor);
  if (anchor !== seenAnchor) {
    setSeenAnchor(anchor);
    if (anchor) setTarget({ anchor });
  }

  // FR-CHECK-06: "go to problem" requests for this page. An outdated problem cannot be placed: the page opens at the
  // top with a note (until dismissed or another problem of the page is revealed).
  const revealRequest = useRevealStore((s) => s.request);
  const reveal = revealRequest?.page === path ? revealRequest : null;
  const [outdatedNote, setOutdatedNote] = useState<number | null>(null);
  if (reveal?.outdated && outdatedNote !== reveal.nonce) setOutdatedNote(reveal.nonce);
  if (reveal && !reveal.outdated && outdatedNote !== null) setOutdatedNote(null);
  const pageReady = page.status === 'ready';
  const pageFailed = page.status === 'error';
  // The page top, once per outdated request (every mode follows `target`).
  const [toppedFor, setToppedFor] = useState<number | null>(null);
  if (reveal?.outdated && pageReady && toppedFor !== reveal.nonce) {
    setToppedFor(reveal.nonce);
    setTarget({ topOffset: 0, selection: { anchor: 0, head: 0 } });
  }
  // The mode on screen handles the others; a page that cannot open drops its request (or the next visit would use it).
  useEffect(() => {
    if (reveal && (pageFailed || (pageReady && reveal.outdated))) useRevealStore.getState().consume(reveal.nonce);
  }, [reveal, pageReady, pageFailed]);

  // Status bar inputs (the save state: {@link SaveStateReporter}).
  const setSaveState = useUiStore((s) => s.setSaveState);
  const setCursor = useUiStore((s) => s.setCursor);
  const setFileInfo = useUiStore((s) => s.setFileInfo);
  const fileInfo = editor.session?.fileInfo ?? view?.fileInfo ?? null;
  useEffect(() => {
    if (effectiveMode === 'read') setCursor(null);
  }, [effectiveMode, setCursor]);
  useEffect(() => {
    if (fileInfo) setFileInfo(fileInfo);
  }, [fileInfo, setFileInfo]);
  useEffect(
    () => () => {
      setCursor(null);
      setSaveState('saved');
    },
    [setCursor, setSaveState],
  );
  useEffect(() => {
    void services.search.recordVisit(path).catch(() => {});
  }, [services, path]);

  // FR-AI-21, FR-AI-44: what is on screen and selected, for the chat's context tags and the AI tools' app context. Read
  // reports the Markdown range of its selection like Edit and Source report theirs, so the chat does not care which
  // mode the page is in.
  const [selection, setSelection] = useState<{ readonly anchor: number; readonly head: number } | null>(null);
  const [readSelection, setReadSelection] = useState<{ readonly shown: string; readonly range: { readonly from: number; readonly to: number } | null } | null>(
    null,
  );
  const chatOpen = useAiUiStore((s) => s.chatOpen);
  const pageTitle = view?.title ?? null;
  useEffect(() => {
    if (pageTitle === null) return;
    const read = effectiveMode === 'read';
    const t = setTimeout(() => {
      services.ai.reportScreen({
        screen: 'page',
        page: { path, title: pageTitle, mode: effectiveMode },
        selection: read ? (readSelection?.range ? { anchor: readSelection.range.from, head: readSelection.range.to } : null) : selection,
        readSelection: read ? (readSelection?.shown.slice(0, 4000) ?? null) : null,
      });
    }, 150);
    return () => clearTimeout(t);
  }, [services, path, pageTitle, effectiveMode, selection, readSelection]);
  useEffect(() => {
    if (effectiveMode !== 'read') {
      setReadSelection(null);
      return;
    }
    let seq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (next: typeof readSelection) =>
      setReadSelection((prev) => (prev?.shown === next?.shown && prev?.range?.from === next?.range?.from && prev?.range?.to === next?.range?.to ? prev : next));
    // Another page or mode starts without a selection.
    settle(null);
    const onChange = () => {
      clearTimeout(timer);
      // A drag changes the selection many times: once it rests, its Markdown range is found in the page's text.
      timer = setTimeout(() => {
        const n = ++seq;
        const article = readArticle();
        const picked = article ? readSelectionIn(article) : null;
        if (!picked) {
          // Like an editor's selection, Read's stays while the user types in the chat or works elsewhere; a click
          // into the page (or a selection of nothing) ends it.
          const sel = document.getSelection();
          const inPage = !!sel?.anchorNode && !!article?.contains(sel.anchorNode);
          if (inPage || !sel || sel.rangeCount === 0) settle(null);
          return;
        }
        void services.pages
          .markdown(path)
          .then(
            (text) => sourceRangeOf(picked.range, text),
            () => null,
          )
          .then((range) => {
            if (n === seq) settle({ shown: picked.shown, range });
          });
      }, 80);
    };
    document.addEventListener('selectionchange', onChange);
    return () => {
      clearTimeout(timer);
      seq++;
      document.removeEventListener('selectionchange', onChange);
    };
  }, [effectiveMode, services, path]);
  useAgentCommand();

  // D-36: what is not written yet is written when the window hides or closes (and the close guard writes it too).
  const session = editor.session;
  useEffect(() => {
    if (!session) return;
    const flush = () => void session.flush().catch(() => {});
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    // A browser tab has no close guard and may not finish a write it starts while closing: the browser asks first while
    // an edit is not written yet (the web app; the desktop's close guard writes it).
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const s = session.state.get();
      if (!isWeb || (!s.writing && !s.error)) return;
      flush();
      e.preventDefault();
      e.returnValue = '';
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [session, isWeb]);

  // FR-EDIT-01: a Read or Edit asked for in the URL becomes the app-wide mode, then leaves the URL (so going back in
  // history does not switch the mode again). Source stays: it is this page's view.
  const pageRoute = route.screen === 'page' && route.path === path ? route : null;
  useEffect(() => {
    if (!requested || !pageRoute) return;
    const wanted: PageMode = requested === 'read' ? 'read' : 'edit';
    if (settings.pageMode !== wanted) {
      void services.settings.update({ pageMode: wanted }).catch(() => {});
      return;
    }
    if (requested !== 'source') replaceRoute(withMode(pageRoute, null));
  }, [requested, pageRoute, settings.pageMode, services]);
  /** Read and Edit switch the app-wide mode (FR-EDIT-01); Source is this page's view inside Edit. */
  const switchMode = (next: ViewMode) => {
    if (next !== 'read' && (readOnly !== null || view === null)) return;
    // Read renders the session's text at once; the switch starts the write (D-36) without waiting for it.
    if (next === 'read') void editor.session?.flush().catch(() => {});
    if (next !== effectiveMode) setTarget(position.current ? { ...position.current } : null);
    const wanted: PageMode = next === 'read' ? 'read' : 'edit';
    if (settings.pageMode !== wanted) void services.settings.update({ pageMode: wanted }).catch(() => {});
    if (next === 'source') {
      if (requested !== 'source') navigate({ screen: 'page', path, mode: 'source', ...(anchor ? { anchor } : {}) });
    } else if (requested && pageRoute) {
      if (requested === 'source') navigate(withMode(pageRoute, null));
      else replaceRoute(withMode(pageRoute, null));
    }
  };
  /** Writes what is not written yet now (Mod+S, Try again; D-36: every change is written shortly after anyway). */
  const writeNow = () => void editor.session?.flush().catch(() => {});
  const openHistory = () => navigate({ screen: 'history', path });

  useCommand({ id: 'page.write', title: 'Write the page to disk now', keys: ['Mod+S'], hidden: true, enabled: () => editor.session !== null, run: writeNow });
  useCommand({
    id: 'page.toggleSource',
    title: 'Edit Markdown source',
    keys: ['Mod+/'],
    // A page the visual editor must not show stays in Source (R3-15).
    enabled: () => view !== null && readOnly === null && (effectiveMode !== 'source' || tooComplex === null),
    run: () => switchMode(effectiveMode === 'source' ? 'edit' : 'source'),
  });
  useCommand({ id: 'page.read', title: 'Switch to Read mode', enabled: () => mode !== 'read', run: () => switchMode('read') });
  useCommand({
    id: 'page.edit',
    title: 'Switch to Edit mode',
    enabled: () => view !== null && readOnly === null && effectiveMode !== 'edit',
    run: () => switchMode('edit'),
  });
  useCommand({ id: 'page.history', title: 'Page history', run: openHistory });

  if (!view) {
    return (
      <div className="ge-pagescreen" data-testid={`screen-page-${mode}`}>
        <PageHeader>
          <span className="ge-crumbs" />
        </PageHeader>
        {page.status === 'error' ? <PageLoadError services={services} path={path} error={page.error} onRetry={page.refresh} /> : null}
        <SaveStateReporter state={sessionState} tracker={tracker} />
      </div>
    );
  }

  const menuOpen = overlay === 'page-menu';
  const split = settings.sourceSplit;
  const notices: ReactNode[] = [];
  // The web app's demo repository (WebEditorDemo): above every other notice.
  if (services.app.web?.demo) notices.push(<DemoBanner key="demo" web={services.app.web} />);
  // The web app: commits that exist only in this browser's storage, and storage that is nearly full (NFR-05).
  else if (services.app.web) notices.push(<UnpushedBanner key="unpushed" />, <StorageFullBanner key="storage" />);
  // D-36: a write that failed (the text stays in the editor; the next change tries again).
  const writeError = writeFailure && !deletedOnDisk ? describeError(new GitEditError(writeFailure.code, writeFailure.message)) : null;
  if (writeError)
    notices.push(
      <Banner
        key="save"
        variant="danger"
        title="Not saved."
        actions={
          <Button size={30} onPress={writeNow} hint="Press to write the page to disk again">
            Try again
          </Button>
        }
      >
        {writeError.title === 'Something went wrong' ? writeError.message : `${writeError.title}. ${writeError.message}`}
      </Banner>,
    );
  // FR-REPO-09, D-36: the file was deleted on disk while the page was open; nothing is written until it is put back.
  if (session && deletedOnDisk)
    notices.push(
      <Banner
        key="deleted"
        variant="warning"
        title="This page was deleted on disk."
        actions={
          <Button variant="primary" size={30} onPress={() => void session.putBack().catch(() => {})} hint="Press to write the page as you see it back to disk">
            Put it back
          </Button>
        }
      >
        It was deleted outside GitEdit.md or by a git command. Your text is still here; changes are not written until you put the page back.
      </Banner>,
    );
  if (editor.error && mode !== 'read' && readOnly === null)
    notices.push(
      <Banner
        key="open"
        variant="danger"
        title="This page cannot be edited."
        actions={
          <Button size={30} onPress={() => switchMode('read')} hint="Press to switch the app to Read mode">
            Switch to Read
          </Button>
        }
      >
        {describeError(editor.error).message}
      </Banner>,
    );
  if (readOnly !== null && mode !== 'read')
    notices.push(
      <Banner key="readonly" variant="warning" icon="lock" title="This page is read-only.">
        {readOnly}
      </Banner>,
    );
  // R3-15, #186: the Markdown parser is not given this page; it shows as it is written.
  if (tooComplex !== null) {
    const recheck = effectiveMode !== 'read' && session?.checkMarkdown ? () => void session.checkMarkdown?.() : null;
    notices.push(
      <Banner
        key="too-complex"
        variant="warning"
        title="This page is shown as plain Markdown."
        {...(recheck
          ? {
              actions: (
                <Button size={30} onPress={recheck} hint="Press to check whether the visual editor can show the page now">
                  Check again
                </Button>
              ),
            }
          : {})}
      >
        {tooComplex} {effectiveMode === 'read' ? 'Its text is shown as it is written.' : 'You can still edit its Markdown here.'}
      </Banner>,
    );
  }
  // FR-DIO-06: plain .drawio files on this page render in-app; the notice offers converting them.
  const plainDiagrams = effectiveMode === 'source' ? [] : plainDiagramRefs(view.rendered, view.path);
  if (plainDiagrams.length) notices.push(<PlainDiagramsBanner key="plain-diagrams" paths={plainDiagrams} />);

  // FR-CHECK-06: an outdated problem was asked for (its text was edited away since the run). "Run checks again" checks
  // this page (its problems are the outdated ones); the note goes once that run is done.
  const recheckPage = () => {
    const note = outdatedNote;
    services.checks
      .run({ kind: 'page', path })
      .result.then(() => setOutdatedNote((n) => (n === note ? null : n)))
      .catch(() => {});
  };
  if (outdatedNote !== null)
    notices.push(
      <Banner
        key="outdated-problem"
        role="status"
        icon="info"
        title="This problem’s text changed since the last run."
        actions={
          <>
            <Button variant="link" size={30} hint="Press to check this page again" onPress={recheckPage}>
              Run checks again
            </Button>
            <IconButton icon="x" size={28} label="Hide this note" hint="Press to hide this note" onPress={() => setOutdatedNote(null)} />
          </>
        }
      />,
    );

  const modeView = (() => {
    if (effectiveMode === 'read')
      return (
        <ReadBody
          page={view}
          session={editor.session}
          tracker={tracker}
          target={target}
          reveal={reveal && !reveal.outdated ? reveal : null}
          onPositionChange={(p) => {
            position.current = p;
          }}
          chatOpen={chatOpen}
        />
      );
    if (!editor.session) return null;
    const View = PAGE_MODE_VIEWS[effectiveMode];
    return (
      <View
        key={effectiveMode}
        mode={effectiveMode}
        page={view}
        session={editor.session}
        currentText={editor.tracker.current}
        target={target}
        split={split && tooComplex === null}
        onCursorChange={setCursor}
        onPositionChange={(p) => {
          position.current = p;
          if (p.selection && (p.selection.anchor !== selection?.anchor || p.selection.head !== selection?.head)) setSelection(p.selection);
        }}
      />
    );
  })();

  const segmented = (
    <SegmentedControl<'read' | 'edit'>
      label="View mode"
      value={effectiveMode === 'read' ? 'read' : 'edit'}
      onChange={(v) => switchMode(v)}
      options={[
        { value: 'read', label: 'Read', icon: 'eye', hint: 'Press to read: every page opens in Read' },
        { value: 'edit', label: 'Edit', icon: 'pencil', disabled: readOnly !== null, hint: 'Press to edit: every page opens in Edit' },
      ]}
    />
  );

  return (
    <div className="ge-pagescreen" data-testid={`screen-page-${effectiveMode}`}>
      <PageHeader>
        <Breadcrumb items={view.breadcrumbs} />
        {effectiveMode === 'source' && tooComplex === null ? (
          <ModePill
            icon="code"
            closeLabel="Close source, back to the visual editor"
            closeHint="Press to go back to the visual editor"
            onClose={() => switchMode('edit')}
          >
            Markdown source
          </ModePill>
        ) : null}
        {readOnly !== null ? <span title={readOnly}>{segmented}</span> : segmented}
        {effectiveMode === 'read' ? (
          <>
            <HeaderDivider />
            <IconButton icon="history" label="Page history" hint="Press to see the page history" onPress={openHistory} />
          </>
        ) : null}
        {effectiveMode === 'edit' ? <IconButton icon="history" label="Page history" hint="Press to see the page history" onPress={openHistory} /> : null}
        {effectiveMode === 'source' && tooComplex === null ? (
          <ToggleButton
            icon="split"
            isSelected={split}
            onChange={(on) => void services.settings.update({ sourceSplit: on })}
            hint="Press to show or hide the preview"
          >
            Split
          </ToggleButton>
        ) : null}
        <AgentHeaderButton />
        <IconButton
          icon="more-horizontal"
          label="More page actions"
          hint="Press to see more page actions"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          pressed={menuOpen}
          data-overlay-anchor="page-menu"
          onPress={() => setOverlay(menuOpen ? null : 'page-menu')}
        />
      </PageHeader>
      {notices.length ? <div className="ge-pagescreen__notices">{notices}</div> : null}
      <div className="ge-pagescreen__main">
        <div className="ge-pagescreen__body">{modeView}</div>
        {chatOpen ? <ChatPanel /> : null}
      </div>
      <AgentSelectionPopover />
      <AddToChatMenu path={path} editorSelection={() => (effectiveMode === 'read' ? null : selection)} />
      <SaveStateReporter state={sessionState} tracker={tracker} />
      {session && conflict ? (
        <DiskConflictDialog
          key={`${conflict.round}:${conflict.at}`}
          session={session}
          conflict={conflict}
          title={view.title}
          displayPath={docsRelative(path, services.repositories.current.get()?.docsRoot ?? '')}
        />
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Mount points for the Edit and Source views (owner: editor team, `screens/page/edit/**`, `screens/page/source/**`).
// The contract is `PageModeViewProps` in `shell/pageModes.ts`. Both views share one editor per session
// (`edit/sharedEditor.ts`), so a mode switch keeps the undo history, caret and scroll.
// ---------------------------------------------------------------------------------------------------------------

export const PAGE_MODE_VIEWS: { readonly edit: PageModeView; readonly source: PageModeView } = {
  edit: EditView,
  source: SourceView,
};

// ---------------------------------------------------------------------------------------------------------------

const NO_STATE: Observable<EditSessionState | null> = { get: () => null, subscribe: () => () => {} };

/** The page view with the version of the session text it shows ({@link TextTracker.version}). */
type ReadPageView = PageView & { readonly textVersion: number };

/** One field of the edit state: the component re-renders only when it changes (`Object.is`). */
function useSelected<T>(state: Observable<EditSessionState | null>, select: (s: EditSessionState | null) => T): T {
  return useSyncExternalStore(state.subscribe, () => select(state.get()));
}

/** The session's write timing (D-36, `WRITE_DELAY_MS` / `WRITE_MAX_WAIT_MS` of the real services). */
const WRITE_DELAY_MS = 500;
const WRITE_MAX_WAIT_MS = 2000;
/** A write that runs longer than this shows "Saving…" (the diagram editor's `slowMs`, D-36). */
const SLOW_WRITE_MS = 400;

/**
 * The status bar's save state for the open page (StatusBar.md §2, D-36):
 * - "Not saved" while a write failed, while the file is deleted on disk (nothing is written until it is put back), and
 *   while the user chooses between their version and a change made on disk (D-37);
 * - "Saving…" once a write keeps the edits off the disk {@link SLOW_WRITE_MS} longer than the write timing allows (the
 *   last change not written that long after its write was due, or no write landed for that long while the user keeps
 *   typing: a slow disk, a write that hangs), until nothing is left to write. Writes that keep up never show it, so
 *   there is no flicker while the user types;
 * - else "Saved to working tree".
 *
 * A component of its own: the write bookkeeping it follows re-renders only it, not the page.
 */
function SaveStateReporter({ state, tracker }: { readonly state: Observable<EditSessionState | null>; readonly tracker: TextTracker }) {
  const failed = useSelected(state, (s) => s?.error != null || s?.deleted === true || s?.conflict != null);
  const writing = useSelected(state, (s) => s?.writing === true);
  const [slow, setSlow] = useState(false);
  // When writing started or a write last landed: the next write is due within the write timing from then.
  const progress = useRef(0);
  useEffect(() => {
    let written = state.get()?.lastWrittenAt ?? null;
    return state.subscribe((s) => {
      if ((s?.lastWrittenAt ?? null) === written) return;
      written = s?.lastWrittenAt ?? null;
      progress.current = Date.now();
    });
  }, [state]);
  useEffect(() => {
    if (!writing) return;
    progress.current = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      const due = Math.min(tracker.changedAt() + WRITE_DELAY_MS, progress.current + WRITE_MAX_WAIT_MS) + SLOW_WRITE_MS;
      if (Date.now() < due) timer = setTimeout(check, due - Date.now());
      else setSlow(true);
    };
    timer = setTimeout(check, 0);
    return () => {
      if (timer) clearTimeout(timer);
      // Once shown, "Saving…" stays until everything is written.
      setSlow(false);
    };
  }, [writing, tracker]);
  const save = failed ? 'failed' : writing && slow ? 'saving' : 'saved';
  const setSaveState = useUiStore((s) => s.setSaveState);
  useEffect(() => setSaveState(save), [save, setSaveState]);
  return null;
}

/** The page route with another mode request (`null`: none, the page shows in the app-wide mode). */
function withMode(route: Extract<Route, { screen: 'page' }>, mode: ViewMode | null): Route {
  return { screen: 'page', path: route.path, ...(mode ? { mode } : {}), ...(route.anchor ? { anchor: route.anchor } : {}) };
}

/** Latest canonical text of the open session, kept outside React state (no re-render per keystroke). */
interface TextTracker {
  current(): string;
  /** A change of the text (typing, `incoming`). Cheap: it runs on the typing path. */
  set(text: string): void;
  /** Starts from the session's text, as version 0: the text the page view was read with. */
  init(text: string): void;
  /** Changes since the session opened (0: none). */
  version(): number;
  /** When the text last changed (`Date.now()`). */
  changedAt(): number;
  /** Called after every change (Read follows the text with it). */
  subscribe(listener: () => void): () => void;
}

function createTextTracker(): TextTracker {
  let text = '';
  let version = 0;
  let changedAt = Date.now();
  const listeners = new Set<() => void>();
  return {
    current: () => text,
    set(t) {
      text = t;
      version++;
      changedAt = Date.now();
      for (const l of listeners) l();
    },
    init(t) {
      text = t;
      changedAt = Date.now();
    },
    version: () => version,
    changedAt: () => changedAt,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Wraps a session so every text that reaches it also lands in the tracker (the views' `currentText`). */
function trackSession(s: PageEditSession, tracker: TextTracker): PageEditSession {
  tracker.init(s.initial.text);
  const wrapped: PageEditSession = {
    id: s.id,
    path: s.path,
    initial: s.initial,
    fileInfo: s.fileInfo,
    state: s.state,
    incoming: s.incoming,
    ...(s.conflictMarkersChanged ? { conflictMarkersChanged: s.conflictMarkersChanged } : {}),
    update(change) {
      tracker.set(change.text);
      s.update(change);
    },
    flush: () => s.flush(),
    putBack: () => s.putBack(),
    resolveConflict: (r) => s.resolveConflict(r),
    close: () => s.close(),
    ...(s.applyAiEdit
      ? {
          applyAiEdit(edits, o) {
            s.applyAiEdit!(edits, o);
          },
        }
      : {}),
  };
  // The marks follow the session (a move re-points them), so read them through.
  if (s.changeMarks) Object.defineProperty(wrapped, 'changeMarks', { get: () => s.changeMarks, enumerable: true });
  // So are git's conflict facts the editor projects regions with (FR-GIT-03, FR-GIT-07): the service sets them on every open.
  Object.defineProperty(wrapped, 'conflictMarkers', { get: () => s.conflictMarkers, enumerable: true });
  return wrapped;
}

/**
 * Opens the page's edit session the first time it is wanted and keeps it for the life of the page screen (Edit and
 * Source share it; Read keeps it so undo survives Edit → Read → Edit), closing it on unmount (the session writes what
 * is pending first, D-36).
 *
 * The page's file can move while it is open (a rename or move in the tree or by the AI, the Undo of one): its session
 * ends with the move (`state.movedTo`), and the page follows the file to its new path, where a new page screen opens it
 * again. At the same address (another spelling of the path on a case-insensitive disk) a new session opens here.
 */
function useEditSession(
  services: AppServices,
  path: RepoPath,
  wanted: boolean,
  tracker: TextTracker,
): { session: PageEditSession | null; error: unknown; tracker: TextTracker } {
  const [session, setSession] = useState<PageEditSession | null>(null);
  const [error, setError] = useState<unknown>(null);
  const mounted = useRef(true);
  const opening = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const movedTo = useSelected(session?.state ?? NO_STATE, (s) => s?.movedTo ?? null);
  // The file moved to the address the page shows (another spelling of its path): the session ended, a new one opens.
  const ended = session !== null && movedTo === path;
  useEffect(() => {
    if (!wanted || (session && !ended) || opening.current) return;
    opening.current = true;
    services.pages.openEditor(path).then(
      (raw) => {
        opening.current = false;
        if (!mounted.current) {
          void raw.close().catch(() => {});
          return;
        }
        setError(null);
        setSession(trackSession(raw, tracker));
      },
      (err: unknown) => {
        opening.current = false;
        if (mounted.current) setError(err);
      },
    );
  }, [services, path, wanted, session, ended, tracker]);
  useEffect(() => {
    if (movedTo === null || movedTo === path) return;
    // The page follows its file; one on its way out already (the tree's rename navigated first) leaves it to the new one.
    const { route } = currentLocation();
    if (route.screen === 'page' && route.path === path) replaceRoute({ ...route, path: movedTo });
  }, [movedTo, path]);
  // Close one task after the cleanup, so React StrictMode's simulated unmount (dev) does not close the live session.
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!session) return;
    if (closing.current) clearTimeout(closing.current);
    closing.current = null;
    const off = session.incoming.subscribe((e) => tracker.set(e.text));
    return () => {
      off();
      closing.current = setTimeout(() => {
        closing.current = null;
        void session.close().catch(() => {});
      }, 0);
    };
  }, [session, tracker]);
  return { session: ended ? null : session, error: wanted ? error : null, tracker };
}

function ReadBody({
  page,
  session,
  tracker,
  target,
  reveal,
  onPositionChange,
  chatOpen,
}: {
  readonly page: ReadPageView;
  /** The page's edit session (Read keeps it after Edit): Read shows its text. */
  readonly session: PageEditSession | null;
  readonly tracker: TextTracker;
  readonly target: PagePosition | null;
  /** A problem of this page to reveal (FR-CHECK-06), consumed once revealed. */
  readonly reveal: RevealRequest | null;
  readonly onPositionChange: (p: PagePosition) => void;
  /** The chat is open beside the page: the outline gives it the room (AiChat board). */
  readonly chatOpen: boolean;
}) {
  const services = useServices();
  const result = useSessionRender(services, page, session, tracker);
  // Problem offsets are in the session's text: wait for its render.
  const readReveal = reveal && result ? readRevealOf(services, reveal) : null;

  // F8 / Shift+F8 (FR-CHECK-06): the next / previous problem of the page after the one revealed last, else after the
  // top of the view; highlighted like a problem chosen in the Problems panel.
  const current = useRef<{ readonly id: string; readonly from: number } | null>(null);
  const top = useRef(0);
  useEffect(() => {
    if (reveal) current.current = { id: reveal.problemId, from: reveal.from };
  }, [reveal]);
  const listed = () => services.checks.forPage(page.path).get();
  const step = (dir: 1 | -1) => {
    const next = stepProblem(listed(), current.current?.id ?? null, current.current?.from ?? top.current, dir);
    if (next) revealProblem(next, { openCard: false });
  };
  const hasProblems = () => listed().some(isShownInEditor);
  useCommand({ id: 'checks.nextProblem', title: 'Next problem', keys: ['F8'], enabled: hasProblems, run: () => step(1) });
  useCommand({ id: 'checks.previousProblem', title: 'Previous problem', keys: ['Shift+F8'], enabled: hasProblems, run: () => step(-1) });

  // The session's last edits are being rendered (just after Edit): nothing rather than the page without them.
  if (!result) return <div className="ge-read" aria-busy="true" data-testid="read-rendering" />;
  return (
    <ReadLayout
      result={result}
      path={page.path}
      lastCommit={page.lastCommit}
      target={target}
      reveal={readReveal}
      onRevealed={(nonce) => useRevealStore.getState().consume(nonce)}
      {...(chatOpen ? { aside: null } : {})}
      onPositionChange={(p) => {
        if (p.topOffset !== undefined) top.current = p.topOffset;
        onPositionChange(p);
      }}
    />
  );
}

/**
 * What Read shows (D-36): the page view while it has the session's text (or there is no session), else the session's
 * text rendered in the markdown worker, again after every change that reaches it in Read (an AI edit, a fix, a change
 * on disk). The write is not waited for, and when it lands the page view has the same text: nothing jumps. Never older
 * than the text Read came in with: just after Edit, `null` until the user's last edits are rendered.
 */
function useSessionRender(services: AppServices, page: ReadPageView, session: PageEditSession | null, tracker: TextTracker): RenderResult | null {
  const version = useSyncExternalStore(tracker.subscribe, tracker.version);
  const [entered] = useState(version);
  // `result: null`: the render failed (the page view is shown instead).
  const [buffer, setBuffer] = useState<{ readonly version: number; readonly result: RenderResult | null } | null>(null);
  const stale = session !== null && version !== page.textVersion;
  const path = page.path;
  useEffect(() => {
    if (!stale) return;
    const controller = new AbortController();
    services.pages.render({ path, text: tracker.current(), variant: 'page', signal: controller.signal }).then(
      (result) => {
        if (!controller.signal.aborted) setBuffer({ version, result });
      },
      () => {
        if (!controller.signal.aborted) setBuffer({ version, result: null });
      },
    );
    return () => controller.abort();
  }, [services, path, stale, version, tracker]);
  if (!stale) return page.rendered;
  // The newest render there is while the next one runs.
  if (buffer && buffer.version >= Math.max(entered, page.textVersion)) return buffer.result ?? page.rendered;
  return page.textVersion >= entered ? page.rendered : null;
}

/** What Read needs to find a requested problem: its range, severity, quote and message (when it is still listed). */
function readRevealOf(services: AppServices, r: RevealRequest): ReadReveal {
  const p = services.checks
    .forPage(r.page)
    .get()
    .find((q) => q.id === r.problemId);
  return {
    nonce: r.nonce,
    from: p?.from ?? r.from,
    to: p?.to ?? r.to,
    severity: p?.severity ?? 'warning',
    quote: p?.quote ?? null,
    ...(p ? { message: p.message } : {}),
  };
}

function PageLoadError({
  services,
  path,
  error,
  onRetry,
}: {
  readonly services: AppServices;
  readonly path: RepoPath;
  readonly error: unknown;
  readonly onRetry: () => void;
}) {
  if (isGitEditError(error) && error.code === 'NOT_FOUND') {
    const root = services.repositories.current.get()?.docsRoot ?? '';
    const home = root ? `${root}/README.md` : 'README.md';
    return (
      <div className="ge-pagescreen__state" role="alert">
        <h1>This page does not exist</h1>
        <p>
          There is no page at <code>{path}</code> in this branch. It may have been moved or deleted.
        </p>
        {home !== path ? <Button onPress={() => navigate({ screen: 'page', path: home, mode: 'read' })}>Open the docs home</Button> : null}
      </div>
    );
  }
  const g = describeError(error);
  return (
    <div className="ge-pagescreen__state" role="alert">
      <h1>{g.title}</h1>
      <p>{g.message}</p>
      <Button onPress={onRetry}>Try again</Button>
    </div>
  );
}
