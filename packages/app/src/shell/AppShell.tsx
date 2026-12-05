import type { ReactNode } from 'react';
import { ProgressBar } from '@gitedit/ui';
import { branchSwitchLabel, useBranchSwitchStore } from '../dialogs/branch/flow';
import { useLocation } from '../router';
import { useObservable, useServices } from '../services/context';
import { TREE_WIDTH_MAX, TREE_WIDTH_MIN, clampTreeWidth } from './Appearance';
import { MODAL_OVERLAYS } from './CommandLayer';
import { PanelResizer } from './PanelResizer';
import { PageTreePanel } from './PageTreePanel';
import { ProblemsPanelSlot } from '../checks/panel/ProblemsPanel';
import { StatusBar } from './StatusBar';
import './shell.css';

/**
 * App shell (Main.md §2.1): left panel 280 (the page tree, or a side panel on Changes/Compare/Merge via `side`), the
 * main column, and the 28 px status bar across the bottom. The divider between the left panel and the main column can
 * be dragged to widen the panel ({@link SideResizer}); 280 is the minimum. There is NO navigation rail; entry points
 * are contextual (status bar, page header, tree context menu, page menu).
 *
 * Overlays sit above everything, including tree and status bar (Main.md §2.1 z-order). They are rendered by
 * `OverlayHost` next to the shell, never inside it:
 * - menus (Branch menu, Page menu, tree context menu) are non-modal: no scrim, the shell stays interactive and the
 *   trigger shows its pressed state (`aria-expanded`); triggers carry `data-overlay-anchor="<overlay>"` so a menu can
 *   anchor to them;
 * - dialogs (QuickOpen, BranchPicker, MergeStart, CommitPicker) are modal: the shell becomes `inert` and
 *   `aria-hidden` under the overlay's scrim (QuickOpen.md §2: "make the background inert, not only aria-hidden").
 *
 * While a branch opens (`useBranchSwitchStore`), a thin indeterminate bar runs along the top and the tree and the main
 * column are dimmed and `inert` (their content still belongs to the previous branch, and edits must not land in it);
 * the status bar says what the switch is doing.
 *
 * The Problems panel (FR-CHECK-05, Problems board) sits at the bottom of the main column, under the screen's content
 * and above the status bar, with its own draggable divider; the tree keeps the full height. It is part of the
 * dimmed, `inert` area while a branch opens. Open state and height are user settings (`problemsPanel`), so the panel
 * comes back on every repository screen.
 */
export function AppShell({ children, side }: { readonly children: ReactNode; readonly side?: ReactNode }) {
  const { overlay } = useLocation();
  const modal = overlay !== null && MODAL_OVERLAYS.has(overlay);
  const switching = useBranchSwitchStore((s) => s.running);
  return (
    <div className="ge-frame" data-testid="app-shell" inert={modal} aria-hidden={modal ? true : undefined}>
      {switching ? (
        <div className="ge-frame__switching" data-testid="branch-switch-progress">
          <ProgressBar label={branchSwitchLabel(switching)} isIndeterminate />
        </div>
      ) : null}
      <div className={`ge-frame__top${switching ? ' is-switching' : ''}`} inert={!!switching} aria-busy={switching ? true : undefined}>
        <div className="ge-frame__side">{side ?? <PageTreePanel />}</div>
        <SideResizer />
        <main className="ge-frame__main">
          {/* Moves the window when the screen has no top header (desktop frame on Windows and Linux, window-frame.css). */}
          <div className="ge-frame__drag" aria-hidden="true" />
          {children}
          <ProblemsPanelSlot />
        </main>
      </div>
      <StatusBar />
    </div>
  );
}

/** The main column keeps at least this much room when the panel is dragged wider (also `max-width` in shell.css). */
const MAIN_MIN_WIDTH = 400;

/**
 * The divider on the right edge of the left panel ({@link PanelResizer}, 8 px wide, centred on the panel's hairline).
 * The design width (280) is the minimum and what a double-click goes back to; the width is the `treeWidth` setting,
 * applied as `--ge-tree-width` by `AppearanceSync`.
 */
function SideResizer() {
  const services = useServices();
  const width = clampTreeWidth(useObservable(services.settings.value).treeWidth);
  return (
    <PanelResizer
      label="Side panel width"
      edge="right"
      width={width}
      min={TREE_WIDTH_MIN}
      max={TREE_WIDTH_MAX}
      reset={TREE_WIDTH_MIN}
      room={() => Math.max(TREE_WIDTH_MIN, Math.min(TREE_WIDTH_MAX, window.innerWidth - MAIN_MIN_WIDTH))}
      panel={(handle) => handle.previousElementSibling}
      cssVar="--ge-tree-width"
      onChange={(px) => void services.settings.update({ treeWidth: px })}
      className="ge-frame__resizer"
      testId="side-resizer"
    />
  );
}

/**
 * The 52 px page header row (Main.md §2.2): `padding 0 16 0 24`, gap 12, hairline at the bottom. Put the
 * {@link Breadcrumb} first (it grows), then the actions. Used by Page (Read/Edit/Source), Folder, History and Diagram.
 * In the desktop frame it is also the top edge of the window (`ge-titlebar`: a drag area ending in a divider and the
 * window buttons; window-frame.css).
 */
export function PageHeader({ children }: { readonly children: ReactNode }) {
  return <header className="ge-pagehead ge-titlebar ge-titlebar--end ge-titlebar--divider">{children}</header>;
}

/** The 1 × 20 `#E8E8E8` divider between the view-mode switch and the header icons (Main.md §2.2 item 3). */
export function HeaderDivider() {
  return <span className="ge-pagehead__divider" aria-hidden="true" />;
}
