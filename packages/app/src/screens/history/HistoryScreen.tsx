import { useEffect, useState, type ReactNode } from 'react';
import { isAbortError } from '@gitedit/platform';
import { Button, ConfirmDialog, Icon, IconButton, SegmentedControl, Spinner } from '@gitedit/ui';
import { useQuery, useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import { longDate } from '../../services/format';
import type { PageHistoryEntry, PageHistoryView, PageRevisionView } from '../../services/types';
import { navigate, type Route } from '../../router';
import { useUiStore } from '../../store';
import { AppShell, HeaderDivider, PageHeader } from '../../shell/AppShell';
import { Breadcrumb } from '../../components/Breadcrumb';
import { ReadLayout } from '../page/read/ReadView';
import { showError } from '../../dialogs/structure/flow';
import { HistoryTimeline } from './HistoryTimeline';
import { compareWithCurrentRoute, compareWithPreviousRoute } from './revisionParams';
import './history.css';

/**
 * Page history · time travel (design-specs/History.md; FR-GIT-08, FR-GIT-09, FR-DIFF-02, FR-TREE-13).
 *
 * - Header: breadcrumb, Read | Edit (Edit disabled: old versions are read-only), divider, the black "pressed" history
 *   button (`Close page history` → back to the page in Read mode).
 * - Right: the History panel (commits touching the page, following renames; the pending entry opens Changes; "Show
 *   older commits" pages through long histories).
 * - Content: the page at the selected commit, rendered read-only by the shared Read layout (images resolve at that
 *   revision), under the black time-travel banner `Old version · Sep 12, 2026 · 7d3a1f2 · read-only` with
 *   `Restore this version` (FR-GIT-09; not on the board, same on-dark outline style), `Compare with current` and
 *   `Compare with previous`.
 * - Restore asks first, then writes that version as an uncommitted change (undoable from the toast) and opens the page.
 * - Default selection: `?sha=` or the newest commit. States: loading, no commits yet, errors with Retry.
 * - The status bar shows `Read-only revision` (route `history`) and the revision's EOL / encoding.
 */
export function HistoryScreen({ path, sha }: { readonly path: string; readonly sha?: string }) {
  const services = useServices();
  const now = services.app.info.now();
  const history = useQuery(
    () => services.git.pageHistory(path),
    [path],
    (i) => i.scope === 'history' && (i.path === null || i.path === path),
  );
  const firstPage = history.status === 'ready' && history.value.path === path ? history.value : null;
  const older = useOlderEntries(path, firstPage);
  const entries: readonly PageHistoryEntry[] = firstPage ? [...firstPage.entries, ...older.entries] : [];
  const cursor = older.loaded ? older.cursor : (firstPage?.cursor ?? null);
  const commits = entries.filter((e) => e.kind === 'commit' && e.sha);
  const selectedSha = sha ?? commits[0]?.sha ?? null;
  const selected = commits.find((e) => e.sha === selectedSha) ?? null;
  const revision = useQuery(() => (selectedSha ? services.pages.atRevision(path, selectedSha) : Promise.resolve(null)), [path, selectedSha]);
  const rev = revision.status === 'ready' && revision.value && revision.value.sha === selectedSha && revision.value.path === path ? revision.value : null;
  const pending = entries.some((e) => e.kind === 'uncommitted');
  const isLatest = !!selectedSha && selectedSha === commits[0]?.sha && !pending;
  const [confirming, setConfirming] = useState(false);

  // Status bar: EOL / encoding of the revision on screen (the save slot reads "Read-only revision" on this route).
  const setFileInfo = useUiStore((s) => s.setFileInfo);
  const setCursor = useUiStore((s) => s.setCursor);
  const eol = rev?.fileInfo.eolLabel;
  const enc = rev?.fileInfo.encodingLabel;
  useEffect(() => {
    setCursor(null);
    setFileInfo(eol && enc ? { eolLabel: eol, encodingLabel: enc } : null);
  }, [eol, enc, setFileInfo, setCursor]);
  useEffect(() => () => setFileInfo(null), [setFileInfo]);

  const historyRoute = (s: string): Route => ({ screen: 'history', path, sha: s });
  const routeFor = (e: PageHistoryEntry): Route => (e.kind === 'uncommitted' || !e.sha ? { screen: 'changes', path } : historyRoute(e.sha));
  const select = (e: PageHistoryEntry) => {
    if (e.kind === 'uncommitted' || !e.sha) navigate({ screen: 'changes', path });
    else navigate(historyRoute(e.sha), { replace: true });
  };

  const restore = async (target: { readonly sha: string; readonly shortSha: string }) => {
    try {
      await services.pages.restoreRevision(path, target.sha);
      // The applied edit's toast (with Undo) comes through `notifications`; the page shows the restored content.
      navigate({ screen: 'page', path });
    } catch (err) {
      if (!isAbortError(err)) showError(err, () => void restore(target));
    }
  };

  const banner =
    selected || rev ? <TimeTravelBanner path={path} revision={rev} entry={selected} isLatest={isLatest} onRestore={() => setConfirming(true)} /> : null;
  const panel = (
    <HistoryTimeline
      entries={entries}
      selectedSha={selectedSha}
      now={now}
      routeFor={routeFor}
      onSelect={select}
      status={history.status === 'ready' ? 'ready' : history.status}
      hasMore={cursor !== null}
      loadingMore={older.loading}
      onLoadMore={() => cursor && older.load(services, cursor)}
    />
  );

  let body;
  if (history.status === 'error') {
    const g = describeError(history.error);
    body = (
      <StateLayout aside={panel}>
        <ScreenState
          title={g.code === 'NOT_FOUND' ? 'This page is not in the repository' : 'The history could not be loaded'}
          message={g.message}
          action={
            <Button size={36} onPress={() => history.refresh()}>
              Retry
            </Button>
          }
        />
      </StateLayout>
    );
  } else if (!firstPage) {
    body = (
      <StateLayout aside={panel}>
        <ScreenState busy title="Loading history…" />
      </StateLayout>
    );
  } else if (!selectedSha) {
    body = (
      <StateLayout aside={panel}>
        <ScreenState
          title="No earlier versions yet"
          message="This page has not been committed. After its first commit, every version shows up here and you can open any of them."
          action={
            <span className="ge-history-state__actions">
              {pending ? (
                <Button size={36} variant="primary" onPress={() => navigate({ screen: 'changes', path })}>
                  Review changes
                </Button>
              ) : null}
              <Button size={36} onPress={() => navigate({ screen: 'page', path })}>
                Back to the page
              </Button>
            </span>
          }
        />
      </StateLayout>
    );
  } else if (rev) {
    body = <ReadLayout result={rev.rendered} path={path} rev={rev.sha} banner={banner} aside={panel} />;
  } else if (revision.status === 'error') {
    body = (
      <StateLayout aside={panel} banner={banner}>
        <ScreenState
          title="This version could not be loaded"
          message={describeError(revision.error).message}
          action={
            <Button size={36} onPress={() => revision.refresh()}>
              Retry
            </Button>
          }
        />
      </StateLayout>
    );
  } else {
    body = (
      <StateLayout aside={panel} banner={banner}>
        <ScreenState busy title="Loading this version…" />
      </StateLayout>
    );
  }

  const restoreTarget = rev ?? selected;
  return (
    <AppShell>
      <div data-testid="screen-history" className="ge-history-screen">
        <PageHeader>
          {rev ? <Breadcrumb items={rev.breadcrumbs} /> : <span className="ge-grow" />}
          <span title="Old versions are read-only. Restore this version to edit it.">
            <SegmentedControl<'read' | 'edit'>
              label="View mode"
              value="read"
              onChange={() => {}}
              options={[
                { value: 'read', label: 'Read', icon: 'eye' },
                { value: 'edit', label: 'Edit', icon: 'pencil', disabled: true },
              ]}
            />
          </span>
          <HeaderDivider />
          <IconButton
            icon="history"
            label="Close page history"
            hint="Press to close page history"
            appearance="inverse"
            pressed
            strokeWidth={1.75}
            onPress={() => navigate({ screen: 'page', path })}
          />
        </PageHeader>
        <div className="ge-history-screen__body">{body}</div>
      </div>
      {confirming && restoreTarget?.sha ? (
        <ConfirmDialog
          isOpen
          onOpenChange={(open) => (open ? undefined : setConfirming(false))}
          title="Restore this version?"
          confirmLabel="Restore this version"
          width={480}
          onConfirm={() => void restore({ sha: restoreTarget.sha!, shortSha: restoreTarget.shortSha ?? restoreTarget.sha!.slice(0, 7) })}
        >
          <RestoreMessage
            title={rev?.title ?? firstPage?.title ?? path}
            date={rev?.date ?? selected?.date ?? null}
            shortSha={restoreTarget.shortSha ?? restoreTarget.sha!.slice(0, 7)}
            pathAtRevision={rev?.pathAtRevision ?? selected?.pathAtCommit ?? path}
            path={path}
            pending={pending}
          />
        </ConfirmDialog>
      ) : null}
    </AppShell>
  );
}

/**
 * The black time-travel banner (History.md §2.2 "TimeTravelBanner"): history icon, `Old version · Sep 12, 2026 ·
 * 7d3a1f2 · read-only`, then the actions on dark. "Restore this version" is not on the board: outline-on-dark like
 * "Compare with current", with the undo icon, first in the row so the solid "Compare with previous" keeps the end.
 */
function TimeTravelBanner({
  path,
  revision,
  entry,
  isLatest,
  onRestore,
}: {
  readonly path: string;
  readonly revision: PageRevisionView | null;
  readonly entry: PageHistoryEntry | null;
  readonly isLatest: boolean;
  readonly onRestore: () => void;
}) {
  const sha = revision?.sha ?? entry?.sha ?? '';
  const shortSha = revision?.shortSha ?? entry?.shortSha ?? sha.slice(0, 7);
  const date = revision?.date ?? entry?.date ?? null;
  // What the commit changed is listed under the page's path in that commit (it may have been renamed since). The
  // working tree side has the current path: Compare pairs the rename itself.
  const pathThen = revision?.pathAtRevision ?? entry?.pathAtCommit ?? path;
  return (
    <div role="status" className="ge-timetravel-banner" data-testid="time-travel-banner">
      <Icon name="history" size={17} strokeWidth={1.9} />
      <span className="ge-timetravel-banner__text">
        <strong>{isLatest ? 'Latest version' : 'Old version'}</strong>
        <span className="ge-timetravel-banner__muted">
          {date ? ` · ${longDate(date)}` : ''} · <span className="ge-timetravel-banner__sha">{shortSha}</span> · read-only
        </span>
      </span>
      {!isLatest ? (
        <Button
          variant="on-dark"
          size={32}
          icon="undo"
          iconSize={14}
          onPress={onRestore}
          hint="Press to restore this version of the page as an uncommitted change"
        >
          Restore this version
        </Button>
      ) : null}
      <Button
        variant="on-dark"
        size={32}
        onPress={() => navigate(compareWithCurrentRoute(path, sha))}
        hint="Press to compare this version with the current page"
      >
        Compare with current
      </Button>
      <Button variant="on-dark-solid" size={32} onPress={() => navigate(compareWithPreviousRoute(pathThen, sha))} hint="Press to see what this commit changed">
        Compare with previous
      </Button>
    </div>
  );
}

function RestoreMessage({
  title,
  date,
  shortSha,
  pathAtRevision,
  path,
  pending,
}: {
  readonly title: string;
  readonly date: string | null;
  readonly shortSha: string;
  readonly pathAtRevision: string;
  readonly path: string;
  readonly pending: boolean;
}) {
  return (
    <div className="ge-restore">
      <p>
        “{title}” goes back to the version of {date ? longDate(date) : 'this commit'} (<span className="ge-restore__mono">{shortSha}</span>). The content is
        written to the working tree as an uncommitted change: review it in Changes and commit it when you are ready, or undo it right away.
      </p>
      {pathAtRevision !== path ? (
        <p>
          The page was at <span className="ge-restore__mono">{pathAtRevision}</span> then; it is restored where it is now,{' '}
          <span className="ge-restore__mono">{path}</span>.
        </p>
      ) : null}
      {pending ? <p className="ge-restore__warning">Your uncommitted changes to this page are replaced.</p> : null}
    </div>
  );
}

function StateLayout({ children, aside, banner }: { readonly children: ReactNode; readonly aside: ReactNode; readonly banner?: ReactNode }) {
  return (
    <div className="ge-read">
      <div className="ge-read__main">
        {banner}
        <div className="ge-history-state">{children}</div>
      </div>
      {aside}
    </div>
  );
}

function ScreenState({
  title,
  message,
  action,
  busy,
}: {
  readonly title: string;
  readonly message?: string;
  readonly action?: ReactNode;
  readonly busy?: boolean;
}) {
  return (
    <div className="ge-history-state__box" role={busy ? 'status' : undefined}>
      {busy ? <Spinner size={18} label={title} /> : null}
      <h1>{title}</h1>
      {message ? <p>{message}</p> : null}
      {action}
    </div>
  );
}

/**
 * "Show older commits": further pages of the history, appended to the first page. The cursors are positions in the
 * walk, so the older pages belong to the first page they were loaded after: they are dropped when another page is
 * shown or when the first page reloads with other commits (a new commit moves every position by one), like the
 * Graph's older pages. A reload with the same commits keeps them.
 */
function useOlderEntries(path: string, first: PageHistoryView | null) {
  const key = `${path}\n${first ? `${first.cursor ?? ''}\n${first.entries.flatMap((e) => (e.kind === 'commit' && e.sha ? [e.sha] : [])).join(' ')}` : ''}`;
  const [state, setState] = useState<{
    readonly key: string;
    readonly entries: readonly PageHistoryEntry[];
    readonly cursor: string | null;
    readonly loaded: boolean;
    readonly loading: boolean;
  }>({ key, entries: [], cursor: null, loaded: false, loading: false });
  const current = state.key === key ? state : { key, entries: [], cursor: null, loaded: false, loading: false };
  const load = (services: ReturnType<typeof useServices>, cursor: string) => {
    if (current.loading) return;
    setState({ ...current, loading: true });
    services.git.pageHistory(path, { cursor }).then(
      (page) =>
        setState((s) =>
          s.key === key
            ? { key, entries: [...s.entries, ...page.entries.filter((e) => e.kind === 'commit')], cursor: page.cursor, loaded: true, loading: false }
            : s,
        ),
      (err: unknown) => {
        setState((s) => (s.key === key ? { ...s, loading: false } : s));
        showError(err);
      },
    );
  };
  return { ...current, load };
}
