import { useEffect, useRef } from 'react';
import { Button as AriaButton } from 'react-aria-components';
import { Icon, Menu, MenuItem, MenuTrigger, Spinner, cx, withHint, type PressHint } from '@gitedit/ui';
import { useLocation } from '../router';
import { useObservable, useServices } from '../services/context';
import type { CheckScope, ChecksState, ProblemSeverity } from '../services/types';
import { rerunChecks, setProblemsPanelOpen, startChecks } from './panel/actions';
import { highestSeverity, pageTitleOf, problemCount, progressText, rerunHint } from './panel/model';
import { SEVERITY_ICON } from './panel/ProblemsList';
import { runAnnouncements } from './runAnnouncements';

/** What the entry shows (ProblemsFooter board); the board's fifth state, out of date, is the `stale` flag on `count` or `clean`. */
export type ChecksEntryMode = 'none' | 'running' | 'count' | 'clean';

/** Props of {@link ChecksEntryView}: everything it shows and the actions it offers. */
export interface ChecksEntryViewProps {
  readonly mode: ChecksEntryMode;
  /** Listed problems (`count`). */
  readonly count: number;
  /** The highest severity among the listed problems (`count`): the count's icon and colour (error, warning or info). */
  readonly severity: ProblemSeverity;
  /** "· may be out of date" + "Run again" after `count` or `clean` (FR-CHECK-03). */
  readonly stale: boolean;
  readonly progress: ChecksState['progress'];
  /** The Problems panel is open (the count is drawn pressed, `aria-expanded`). */
  readonly panelOpen: boolean;
  /** The page on screen ("This page" is disabled without one) and its title (the item's hint text). */
  readonly page: { readonly path: string; readonly title: string } | null;
  /** Pages under the docs root ("All pages" hint text). */
  readonly pageCount: number;
  /** The hint of "Run again" (what it checks: `ChecksState.rerunScope`, see `rerunHint`). */
  readonly rerunHint: PressHint;
  /** Polite live region text (run started / finished). */
  readonly announcement: string;
  readonly onRun: (scope: CheckScope) => void;
  readonly onCancel: () => void;
  readonly onRerun: () => void;
  readonly onTogglePanel: () => void;
}

/** The entry's state from the service's (cleared lists offer "Run checks" again, as before the first run). */
export function checksEntryMode(state: ChecksState): ChecksEntryMode {
  if (state.status === 'running') return 'running';
  if (state.status === 'done') return state.problems.length > 0 ? 'count' : 'clean';
  return 'none';
}

/**
 * The checks entry of the status bar (FR-CHECK-01, FR-CHECK-04; StatusBar and ProblemsFooter boards), between the
 * save state and the line endings. Before a run (and after "Clear all"): "Run checks ▴", a menu opening upward with
 * "This page" (the page title) and "All pages" (the page count). While running: "Checking 120 / 486 pages…" and
 * Cancel. After a run: the problem count with the icon and colour of its highest severity (error, else warning, else
 * info), which shows or hides the Problems panel (it never opens
 * by itself), or "No problems"; after edits "· may be out of date" and "Run again". A polite live region says when a
 * run starts and what it found ("Checks finished: 9 problems in 4 pages."). Rendered even before the git state loads.
 */
export function ChecksEntry() {
  const services = useServices();
  const state = useObservable(services.checks.state);
  const panelOpen = useObservable(services.settings.value).problemsPanel.open;
  const tree = useObservable(services.workspace.tree);
  const { route } = useLocation();
  const announcement = useObservable(runAnnouncements(services.checks));
  const page = route.screen === 'page' ? { path: route.path, title: pageTitleOf(tree, route.path) } : null;
  return (
    <ChecksEntryView
      mode={checksEntryMode(state)}
      count={state.problems.length}
      severity={highestSeverity(state.problems) ?? 'error'}
      stale={state.stale}
      progress={state.progress}
      panelOpen={panelOpen}
      page={page}
      pageCount={tree?.pageCount ?? state.lastRun?.pageCount ?? 0}
      rerunHint={rerunHint(state.rerunScope, state.rerunScope.kind === 'page' ? pageTitleOf(tree, state.rerunScope.path) : null)}
      announcement={announcement}
      onRun={(scope) => startChecks(services, scope)}
      onCancel={() => services.checks.cancel()}
      onRerun={() => rerunChecks(services)}
      onTogglePanel={() => setProblemsPanelOpen(services, !panelOpen, { focus: !panelOpen })}
    />
  );
}

/**
 * The entry without services (also drawn in the gallery). Its controls change with the state (Run checks → Cancel →
 * the count), so the focus is handed on: when the focused control went away, or a run was started from the menu, the
 * entry's new control takes the focus instead of letting it fall to the document.
 */
export function ChecksEntryView(props: ChecksEntryViewProps) {
  const ref = useRef<HTMLSpanElement | null>(null);
  /** The focus is (or was, until its control went away) in the entry, or a run was chosen from its menu. */
  const hadFocus = useRef(false);
  const { mode, onRun } = props;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onFocusIn = () => {
      hadFocus.current = true;
    };
    const onFocusOut = (e: FocusEvent) => {
      const to = e.relatedTarget as Node | null;
      if (to !== null) {
        if (!el.contains(to)) hadFocus.current = false;
        return;
      }
      // No new focus: the user clicked elsewhere (the control is still there), or the control went away.
      const from = e.target as HTMLElement;
      queueMicrotask(() => {
        if (from.isConnected) hadFocus.current = false;
      });
    };
    el.addEventListener('focusin', onFocusIn);
    el.addEventListener('focusout', onFocusOut);
    return () => {
      el.removeEventListener('focusin', onFocusIn);
      el.removeEventListener('focusout', onFocusOut);
    };
  }, []);

  // The state changed (Run checks → Checking … → the count): hand the focus to the new control if it was in the entry.
  // The frame is kept across renders (a run re-renders on every page) and cancelled only by the next change or unmount.
  const shownMode = useRef(mode);
  const frame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  useEffect(() => {
    if (shownMode.current === mode) return;
    shownMode.current = mode;
    cancelAnimationFrame(frame.current);
    if (!hadFocus.current) return;
    // Two frames: after react-aria has tried to give the focus back to a menu trigger that is gone.
    frame.current = requestAnimationFrame(() => {
      frame.current = requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active !== null && active !== document.body) return;
        ref.current?.querySelector<HTMLElement>('[data-checks-entry-focus]')?.focus();
      });
    });
  });

  const run = (scope: CheckScope) => {
    hadFocus.current = true;
    onRun(scope);
  };

  return (
    <span ref={ref} className="ge-sbar__checks" data-testid="checks-entry" data-mode={mode}>
      <EntryBody {...props} onRun={run} />
      <span className="ge-visually-hidden" role="status" data-testid="checks-announcement">
        {props.announcement}
      </span>
    </span>
  );
}

function EntryBody({
  mode,
  count,
  severity,
  stale,
  progress,
  panelOpen,
  page,
  pageCount,
  rerunHint: rerunHintText,
  onRun,
  onCancel,
  onRerun,
  onTogglePanel,
}: ChecksEntryViewProps) {
  if (mode === 'none') return <RunChecksMenu page={page} pageCount={pageCount} onRun={onRun} />;
  if (mode === 'running') {
    const p = progressText(progress);
    return (
      <span className="ge-sbar__item ge-sbar__checking" data-testid="checks-progress">
        <Spinner size={13} label="Checking pages" />
        <span className="ge-sbar__checking-text">
          Checking <span className="ge-sbar__mono">{p.count}</span> {p.noun}…
        </span>
        {withHint(
          <AriaButton className="ge-sbar__cancel" data-checks-entry-focus="" onPress={onCancel}>
            Cancel
          </AriaButton>,
          'Press to stop the check',
          'top',
        )}
      </span>
    );
  }
  const text = mode === 'count' ? problemCount(count) : 'No problems';
  const icon = mode === 'count' ? SEVERITY_ICON[severity] : { icon: 'check-circle' as const, strokeWidth: 2 };
  const label = mode === 'count' ? `${text}${stale ? ', results may be out of date' : ''}. Show the problems panel` : undefined;
  return (
    <>
      {withHint(
        <AriaButton
          className={cx('ge-sbar__btn', mode === 'count' ? `ge-sbar__problems ge-sbar__problems--${severity}` : 'ge-sbar__clean', panelOpen && 'is-pressed')}
          aria-label={label}
          aria-expanded={panelOpen}
          data-checks-entry-focus=""
          data-testid="checks-toggle"
          onPress={onTogglePanel}
        >
          <Icon name={icon.icon} size={13} strokeWidth={icon.strokeWidth} />
          <span>{text}</span>
        </AriaButton>,
        mode === 'count' ? 'Press to show or hide the list of problems' : panelOpen ? 'Press to hide the problems panel' : 'Press to show the problems panel',
        'top',
      )}
      {stale ? (
        <>
          <span className="ge-sbar__stale">· may be out of date</span>
          {withHint(
            <AriaButton className="ge-sbar__btn ge-sbar__rerun" data-testid="checks-rerun" onPress={onRerun}>
              Run again
            </AriaButton>,
            rerunHintText,
            'top',
          )}
        </>
      ) : null}
    </>
  );
}

/** "Run checks ▴": a menu opening upward (This page · its title, All pages · their number). */
function RunChecksMenu({ page, pageCount, onRun }: Pick<ChecksEntryViewProps, 'page' | 'pageCount' | 'onRun'>) {
  return (
    <MenuTrigger>
      {withHint(
        <AriaButton className="ge-sbar__btn ge-sbar__run" data-checks-entry-focus="" data-testid="checks-run">
          <Icon name="list-checks" size={13} strokeWidth={2} />
          <span>Run checks</span>
          <Icon name="chevron-up" size={11} strokeWidth={2.4} />
        </AriaButton>,
        'Press to choose which pages to check',
        'top',
      )}
      <Menu
        aria-label="Check"
        density="context"
        width={240}
        iconSize={14}
        iconStrokeWidth={1.9}
        placement="top start"
        className="ge-sbar__checks-menu"
        disabledKeys={page ? [] : ['page']}
        onAction={(key) => {
          if (key === 'page' && page) onRun({ kind: 'page', path: page.path });
          else if (key === 'all') onRun({ kind: 'all' });
        }}
      >
        <MenuItem id="page" icon="page" {...(page ? { meta: <span className="ge-sbar__menu-meta">{page.title}</span> } : {})}>
          This page
        </MenuItem>
        <MenuItem id="all" icon="files" meta={<span className="ge-sbar__menu-meta">{pageCount}</span>}>
          All pages
        </MenuItem>
      </Menu>
    </MenuTrigger>
  );
}
