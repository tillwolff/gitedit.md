import { Fragment, useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { ToggleButton as AriaToggleButton } from 'react-aria-components';
import { Button, Icon, IconButton, Menu, MenuItem, SegmentedControl, Select, Spinner, SplitButton, cx, withHint } from '@gitedit/ui';
import { showError, showInfo } from '../../dialogs/structure/flow';
import { useLocation } from '../../router';
import { useObservable, useServices } from '../../services/context';
import type { AppServices, ChecksState, ProblemSeverity, ProblemView } from '../../services/types';
import { revealProblem, useRevealStore } from '../reveal';
import { focusChecksEntry, rerunChecks, setProblemsPanelOpen, startChecks } from './actions';
import {
  CATEGORY_OPTIONS,
  PANEL_DEFAULT_HEIGHT,
  PANEL_MIN_HEIGHT,
  RUN_SCOPE_SHORT,
  SEVERITIES,
  SEVERITY_PLURAL,
  autofixHint,
  autofixLabel,
  autofixResult,
  checkScopeOf,
  clampPanelHeight,
  maxPanelHeight,
  pageCount,
  pageTitleOf,
  panelView,
  progressText,
  rerunHint,
  rowsOf,
  runHint,
  severityHint,
  summaryText,
  type CategoryFilter,
  type PanelView,
  type RunScope,
  type SeverityFilter,
} from './model';
import { ProblemsList, SEVERITY_ICON } from './ProblemsList';
import { useProblemsPanelStore } from './store';

/** ↑/↓ on the divider change the height by this much. */
const KEY_STEP = 16;
/** Elements the panel hands the focus to when the focused control goes away (list row, empty-state action). */
const FOCUS_TARGETS = '[role="treeitem"][tabindex="0"], [data-panel-focus]';

/**
 * Where the Problems panel goes (`AppShell`, at the bottom of the main column as on the Problems board): the panel
 * while `settings.problemsPanel.open` and a repository is open, else nothing. It binds the panel's UI state and the
 * pending "go to problem" request to the open repository while the panel is closed too, so a problem revealed then
 * (F8 in Read) is still selected when it opens, and another repository never reveals a problem of this one.
 */
export function ProblemsPanelSlot() {
  const services = useServices();
  const panel = useObservable(services.settings.value).problemsPanel;
  const repo = useObservable(services.repositories.current);
  const repoId = repo?.id ?? null;
  const forRepository = useProblemsPanelStore((s) => s.forRepository);
  useEffect(() => {
    forRepository(repoId);
    useRevealStore.getState().forRepository(repoId);
  }, [forRepository, repoId]);
  if (!panel.open || !repo) return null;
  return <ProblemsPanel height={panel.height} />;
}

/**
 * The Problems panel (FR-CHECK-05, FR-CHECK-06, FR-CHECK-09; Problems board). A bottom panel with a draggable divider
 * (`separator`: drag, or ↑/↓ and Home/End; double-click for the default; 160 px to 70 % of the window; the height is
 * the `problemsPanel.height` setting). Header: "Problems", severity toggles with counts (none pressed shows all),
 * the last run ("Checked 486 pages · 2 min ago", "Cleared · …", progress with Cancel while running, "Results may be
 * out of date" with Run again), All pages | This page, the category select, "Autofix {count}" (the safe fixes of the
 * problems in the list), "Run checks" (All pages / This page / Pages changed on this branch), "Clear all", Close.
 * Body: the problems grouped by page ({@link ProblemsList}), or an empty state (no run yet, nothing found, cleared,
 * nothing on this page, filtered to nothing). Opening a problem reveals it on its page (`revealProblem`).
 */
export function ProblemsPanel({ height }: { readonly height: number }) {
  const services = useServices();
  const state = useObservable(services.checks.state);
  const tree = useObservable(services.workspace.tree);
  const { route } = useLocation();
  const ui = useProblemsPanelStore();
  const windowHeight = useWindowHeight();
  const now = useNow(services);
  const titleId = useId();
  const sectionRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  /** The control in the panel that has the focus (kept while it goes away or becomes disabled, see below). */
  const focused = useRef<HTMLElement | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [fixing, setFixing] = useState(false);

  // Opened from the status bar: take the focus (the list's tab stop, else the heading).
  const focusRequest = ui.focusRequest;
  useEffect(() => {
    if (focusRequest === null) return;
    useProblemsPanelStore.getState().consumeFocus();
    (sectionRef.current?.querySelector<HTMLElement>(FOCUS_TARGETS) ?? headingRef.current)?.focus();
  }, [focusRequest]);

  // Which control in the panel has the focus. Kept when it goes away or becomes disabled while focused (no new focus
  // target); dropped when the focus moves elsewhere or the user clicks outside (the control is still there).
  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return;
    const onFocusIn = (e: FocusEvent) => {
      focused.current = e.target as HTMLElement;
    };
    const onFocusOut = (e: FocusEvent) => {
      const el = e.target as HTMLElement;
      const to = e.relatedTarget as Node | null;
      if (to !== null) {
        if (!section.contains(to)) focused.current = null;
        return;
      }
      queueMicrotask(() => {
        if (focused.current === el && el.isConnected && !el.matches(':disabled')) focused.current = null;
      });
    };
    section.addEventListener('focusin', onFocusIn);
    section.addEventListener('focusout', onFocusOut);
    return () => {
      section.removeEventListener('focusin', onFocusIn);
      section.removeEventListener('focusout', onFocusOut);
    };
  }, []);

  // The focused control went away (Clear all, a fixed last problem) or became disabled (Autofix at 0): keep the focus
  // in the panel instead of letting it fall to the document.
  useEffect(() => {
    const el = focused.current;
    if (!el) return;
    const active = document.activeElement;
    const gone = !el.isConnected || el.matches(':disabled');
    if (!gone || (active !== null && active !== document.body && active !== el)) return;
    focused.current = null;
    (sectionRef.current?.querySelector<HTMLElement>(FOCUS_TARGETS) ?? headingRef.current)?.focus();
  });

  const currentPage = route.screen === 'page' ? route.path : null;
  const scope = ui.scope === 'page' && currentPage !== null ? 'page' : 'all';
  const view = panelView(state.problems, { page: scope === 'page' ? currentPage : null, category: ui.category, severities: ui.severities });
  const rows = rowsOf(view.groups, ui.collapsed);
  const effectiveHeight = clampPanelHeight(height, windowHeight);
  const fixable = view.autofixIds.length;
  const listed = state.status === 'done' || state.status === 'running';
  const stale = state.status === 'done' && state.stale;

  const commitHeight = (px: number) => {
    const current = services.settings.value.get().problemsPanel;
    if (px !== current.height) void services.settings.update({ problemsPanel: { ...current, height: px } });
  };
  const run = (s: RunScope) => {
    const checkScope = checkScopeOf(s, currentPage);
    if (checkScope) startChecks(services, checkScope);
  };
  // Selects the problem too (`revealProblem` makes the panel follow it). Opened from the list while it has the focus,
  // the panel of the page's screen takes it back (another screen mounts its own panel).
  const open = (p: ProblemView) => revealProblem(p, { panelFocus: sectionRef.current?.contains(document.activeElement) === true });
  const autofix = async () => {
    if (fixable === 0 || fixing) return;
    setFixing(true);
    setAnnouncement('');
    try {
      const result = autofixResult(await services.checks.autofix(view.autofixIds));
      setAnnouncement(result.message);
      if (result.skippedNote) showInfo(result.skippedNote);
    } catch (err) {
      showError(err);
    } finally {
      setFixing(false);
    }
  };
  const clearAll = () => {
    try {
      services.checks.clear();
    } catch (err) {
      showError(err);
    }
  };
  const close = () => {
    focusChecksEntry();
    setProblemsPanelOpen(services, false);
  };

  return (
    <>
      <PanelResizer height={effectiveHeight} max={maxPanelHeight(windowHeight)} sectionRef={sectionRef} onCommit={commitHeight} />
      <section ref={sectionRef} className="ge-problems" aria-labelledby={titleId} data-testid="problems-panel" style={{ height: effectiveHeight }}>
        {/* A run going on or an out-of-date list: the longer status text gets the room (shell.css). */}
        <div className={cx('ge-problems__head', state.status === 'running' && 'is-running', stale && 'is-stale')}>
          <div className="ge-problems__lead">
            <h2 ref={headingRef} id={titleId} tabIndex={-1} className="ge-problems__title">
              Problems
            </h2>
            {listed ? <SeverityToggles counts={view.counts} filter={ui.severities} onToggle={ui.toggleSeverity} /> : null}
            <RunSummary
              state={state}
              now={now}
              rerunPageTitle={state.rerunScope.kind === 'page' ? pageTitleOf(tree, state.rerunScope.path) : null}
              onCancel={() => services.checks.cancel()}
              onRerun={() => rerunChecks(services)}
            />
          </div>
          <div className="ge-problems__tools">
            <SegmentedControl<'all' | 'page'>
              label="Which pages"
              size="xs"
              value={scope}
              onChange={ui.setScope}
              options={[
                { value: 'all', label: 'All pages', hint: 'Press to show the problems of every page' },
                { value: 'page', label: 'This page', disabled: currentPage === null, hint: 'Press to show only the problems of this page' },
              ]}
            />
            <Select<{ id: CategoryFilter; label: string }>
              aria-label="Filter by category"
              variant="picker"
              placement="bottom end"
              className="ge-problems__category"
              options={CATEGORY_OPTIONS}
              selectedKey={ui.category}
              onSelectionChange={(key) => {
                if (key !== null) ui.setCategory(key as CategoryFilter);
              }}
            />
            <span className="ge-problems__sep" aria-hidden="true" />
            <Button
              variant="secondary"
              size={28}
              icon="wand"
              iconSize={13}
              className="ge-problems__action ge-problems__autofix"
              aria-label={autofixLabel(fixable)}
              isDisabled={fixable === 0 || fixing}
              data-testid="problems-autofix"
              {...(fixable > 0 ? { hint: autofixHint(fixable) } : {})}
              trailing={<span className="ge-problems__autofix-count">{fixable}</span>}
              onPress={() => void autofix()}
            >
              Autofix
            </Button>
            <SplitButton
              label="Run checks"
              icon="list-checks"
              className="ge-problems__run"
              data-testid="problems-run"
              onPress={() => run(ui.runScope)}
              hint={runHint(ui.runScope, state.lastRun !== null)}
              isDisabled={ui.runScope === 'page' && currentPage === null}
              menuLabel={RUN_SCOPE_SHORT[ui.runScope]}
              menuAriaLabel={`${RUN_SCOPE_SHORT[ui.runScope]}. Choose pages to check: all pages, this page, pages changed on this branch`}
              menuHint="Press to choose which pages to check"
              menu={
                <Menu
                  aria-label="Pages to check"
                  placement="bottom end"
                  width={300}
                  disabledKeys={currentPage === null ? ['page'] : []}
                  onAction={(key) => {
                    if (key !== 'all' && key !== 'page' && key !== 'branch') return;
                    ui.setRunScope(key);
                    run(key);
                  }}
                >
                  <MenuItem id="all" icon="files" meta={<span className="ge-problems__menu-meta">{tree?.pageCount ?? ''}</span>}>
                    All pages
                  </MenuItem>
                  <MenuItem
                    id="page"
                    icon="page"
                    {...(currentPage ? { meta: <span className="ge-problems__menu-meta">{pageTitleOf(tree, currentPage)}</span> } : {})}
                  >
                    This page
                  </MenuItem>
                  <MenuItem id="branch" icon="git-branch">
                    Pages changed on this branch
                  </MenuItem>
                </Menu>
              }
            >
              Run checks
            </SplitButton>
            <Button
              variant="ghost"
              size={28}
              icon="trash"
              iconSize={13}
              className="ge-problems__action ge-problems__clear"
              hint="Press to clear all problems from the list and the page"
              isDisabled={!listed}
              data-testid="problems-clear"
              onPress={clearAll}
            >
              Clear all
            </Button>
            <IconButton icon="x" size={28} iconSize={15} label="Close problems panel" hint="Press to close the panel" onPress={close} />
          </div>
        </div>
        <div className="ge-problems__body">
          {rows.length > 0 ? (
            <ProblemsList
              rows={rows}
              docsRoot={tree?.docsRoot ?? ''}
              selectedId={ui.selectedId}
              followNonce={ui.followNonce}
              focusKey={ui.focusKey}
              onFocusKey={ui.setFocusKey}
              onOpen={open}
              onExpand={ui.setGroupExpanded}
            />
          ) : (
            <EmptyBody
              state={state}
              view={view}
              thisPage={scope === 'page'}
              onRun={() => run(ui.runScope === 'page' && currentPage === null ? 'all' : ui.runScope)}
              onRerun={() => rerunChecks(services)}
              onShowAllPages={() => ui.setScope('all')}
              onResetFilters={ui.resetFilters}
            />
          )}
        </div>
        <span className="ge-visually-hidden" role="status" data-testid="problems-announcement">
          {announcement}
        </span>
      </section>
    </>
  );
}

/** Error / warning / info toggles with counts (`role="group"`; none pressed shows every severity). */
function SeverityToggles({
  counts,
  filter,
  onToggle,
}: {
  readonly counts: PanelView['counts'];
  readonly filter: SeverityFilter;
  readonly onToggle: (s: ProblemSeverity) => void;
}) {
  return (
    <div role="group" aria-label="Filter by severity. None pressed shows all" className="ge-problems__severities">
      {SEVERITIES.map((s) => (
        <Fragment key={s}>
          {withHint(
            <AriaToggleButton className="ge-problems__sev-toggle" isSelected={filter[s]} onChange={() => onToggle(s)} data-testid={`problems-severity-${s}`}>
              <Icon
                name={SEVERITY_ICON[s].icon}
                size={13}
                strokeWidth={SEVERITY_ICON[s].strokeWidth}
                label={SEVERITY_PLURAL[s]}
                className={`ge-problems__sev ge-problems__sev--${s}`}
              />
              {counts[s]}
            </AriaToggleButton>,
            severityHint(s, filter),
          )}
        </Fragment>
      ))}
    </div>
  );
}

/** The last run ("Checked 486 pages · 2 min ago"), the run going on (progress + Cancel), or "Results may be out of date" + Run again. */
function RunSummary({
  state,
  now,
  rerunPageTitle,
  onCancel,
  onRerun,
}: {
  readonly state: ChecksState;
  readonly now: Date;
  /** Title of the page "Run again" checks when it checks one page (`state.rerunScope`). */
  readonly rerunPageTitle: string | null;
  readonly onCancel: () => void;
  readonly onRerun: () => void;
}) {
  if (state.status === 'running') {
    const p = progressText(state.progress);
    return (
      <span className="ge-problems__running" data-testid="problems-progress">
        <Spinner size={13} label="Checking pages" />
        <span className="ge-problems__summary">
          Checking <span className="ge-problems__mono">{p.count}</span> {p.noun}…
        </span>
        <Button variant="secondary" size={24} className="ge-problems__cancel" hint="Press to stop the check" onPress={onCancel}>
          Cancel
        </Button>
      </span>
    );
  }
  // Out of date: that is what matters now (it takes the place of "Checked … ago"), with the way to fix it.
  if (state.status === 'done' && state.stale)
    return (
      <span className="ge-problems__stale" data-testid="problems-stale">
        <span className="ge-problems__summary">Results may be out of date</span>
        <Button variant="link" size={24} hint={rerunHint(state.rerunScope, rerunPageTitle)} onPress={onRerun}>
          Run again
        </Button>
      </span>
    );
  return (
    <span className="ge-problems__summary" data-testid="problems-summary">
      {summaryText(state, now)}
    </span>
  );
}

/** Why the list is empty, with the way on (Problems board "No problems to show. The list was cleared."). */
function EmptyBody({
  state,
  view,
  thisPage,
  onRun,
  onRerun,
  onShowAllPages,
  onResetFilters,
}: {
  readonly state: ChecksState;
  readonly view: PanelView;
  readonly thisPage: boolean;
  readonly onRun: () => void;
  readonly onRerun: () => void;
  readonly onShowAllPages: () => void;
  readonly onResetFilters: () => void;
}) {
  let message: string;
  let action: { readonly label: string; readonly hint: `Press to ${string}`; readonly onPress: () => void } | null = null;
  if (state.status === 'none') {
    message = 'No checks yet. Run checks to find broken links, misspellings and other problems.';
    action = { label: 'Run checks', hint: 'Press to check the pages', onPress: onRun };
  } else if (state.status === 'cleared') {
    message = 'No problems to show. The list was cleared.';
    action = { label: 'Run checks', hint: 'Press to check the pages again', onPress: onRerun };
  } else if (state.problems.length === 0) {
    message = state.status === 'running' ? 'Checking pages…' : `No problems found. Checked ${pageCount(state.lastRun?.pageCount ?? 0)}.`;
  } else if (view.inScope === 0 && thisPage) {
    message = 'No problems on this page.';
    action = { label: 'Show all pages', hint: 'Press to show the problems of every page', onPress: onShowAllPages };
  } else {
    message = 'No problems match the filters.';
    action = { label: 'Show all problems', hint: 'Press to show every severity and category', onPress: onResetFilters };
  }
  return (
    <div className="ge-problems__empty" data-testid="problems-empty">
      <p className="ge-problems__empty-message">{message}</p>
      {action ? (
        <Button variant="secondary" size={28} className="ge-problems__action" data-panel-focus="" hint={action.hint} onPress={action.onPress}>
          {action.label}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The divider above the panel (a `separator`, 8 px tall, centred on the panel's top border). Drag it, or focus it and
 * press ↑/↓ (Home/End: smallest/largest), to change the height; a double-click goes back to the default. While
 * dragging only the panel's inline height changes; the height goes to the setting when the drag ends.
 */
function PanelResizer({
  height,
  max,
  sectionRef,
  onCommit,
}: {
  readonly height: number;
  readonly max: number;
  readonly sectionRef: RefObject<HTMLElement | null>;
  readonly onCommit: (px: number) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const fit = (px: number) => clampPanelHeight(px, window.innerHeight);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const section = sectionRef.current;
    if (e.button !== 0 || !section) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const startY = e.clientY;
    const startHeight = section.getBoundingClientRect().height || height;
    let next = height;
    handle.setPointerCapture?.(e.pointerId);
    setDragging(true);
    const onMove = (ev: PointerEvent) => {
      next = fit(startHeight + startY - ev.clientY);
      section.style.height = `${next}px`;
    };
    const onEnd = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
      setDragging(false);
      onCommit(next);
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const target =
      e.key === 'ArrowUp' ? height + KEY_STEP : e.key === 'ArrowDown' ? height - KEY_STEP : e.key === 'Home' ? PANEL_MIN_HEIGHT : e.key === 'End' ? max : null;
    if (target === null) return;
    e.preventDefault();
    onCommit(fit(target));
  };

  return (
    <div
      className={cx('ge-problems-resizer', dragging && 'is-dragging')}
      role="separator"
      aria-orientation="horizontal"
      aria-label="Problems panel height"
      aria-valuemin={PANEL_MIN_HEIGHT}
      aria-valuemax={max}
      aria-valuenow={height}
      tabIndex={0}
      data-testid="problems-resizer"
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={() => onCommit(fit(PANEL_DEFAULT_HEIGHT))}
    />
  );
}

/** `window.innerHeight`, following resizes (the 70 % limit). */
function useWindowHeight(): number {
  const [h, setH] = useState(() => window.innerHeight);
  useEffect(() => {
    const onResize = () => setH(window.innerHeight);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return h;
}

/** The services' clock, re-read every 30 s so "2 min ago" stays current. */
function useNow(services: AppServices): Date {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 30_000);
    return () => clearInterval(id);
  }, []);
  return clock(services, tick);
}

/** Reads the clock; `tick` makes the dependency explicit for the React Compiler. */
function clock(services: AppServices, tick: number): Date {
  void tick;
  return services.app.info.now();
}
