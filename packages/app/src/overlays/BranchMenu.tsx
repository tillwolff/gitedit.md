import { useRef, useState } from 'react';
import { Menu as AriaMenu, type Key } from 'react-aria-components';
import { formatShortcut } from '@gitedit/platform';
import { Icon, MenuItem, MenuSeparator, Popover, type IconName } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import { agoLabel, plural } from '../services/format';
import type { GitStateView } from '../services/types';
import { navigate, parseLocation, setOverlay } from '../router';
import { GIT_OP_PROGRESS, openBranchDialog, pushPullDisabled, runGitOperation, shownBranch, useGitOpsStore, type GitOpKind } from '../dialogs/branch';
import { operationNoun } from '../screens/merge/model';
import './branch-overlays.css';

/** Icon stroke widths of the Branch board (Branch.md §7); all icons render at 14 px. */
const STROKE: Partial<Record<IconName, number>> = { 'git-compare': 1.9, 'git-merge': 1.9, refresh: 1.9 };

function Lead({ name }: { readonly name: IconName }) {
  return <Icon name={name} size={14} strokeWidth={STROKE[name] ?? 2} className="ge-menu-item__icon" />;
}

/**
 * Branch menu (design-specs/Branch.md; FR-GIT-03, FR-GIT-04, FR-GIT-05, FR-DIFF-02, FR-GIT-07, FR-GIT-13, FR-GIT-14).
 * Opens upward from the status bar's branch pill (`overlay=branch-menu`): left edge 2 px left of the pill, bottom
 * 6 px above the status bar, 280 wide, header density (34 px items, 14 px icons).
 *
 * Items: Open branch… (Ctrl B → BranchPicker) · New branch… (dialog) · Delete branch… (BranchPicker in `delete` mode,
 * BranchDelete board) | Compare with main (Compare, FR-DIFF-02
 * "Compare my branch with main") · Merge… (MergeStart; "Open merge" while one runs, FR-GIT-14) | Push n commits ·
 * Pull (meta `Up to date` / `↓3`) · Fetch (meta: last fetch). Push, pull and fetch run in place: the menu stays
 * open, the meta turns into the progress word (`Pushing…`), the status bar refreshes and a toast reports the
 * outcome (FR-GIT-03). Without an upstream, Push reads `Publish branch`; Pull is disabled. Esc, a click outside or a
 * second click on the pill close it; focus returns to the pill.
 */
export function BranchMenu() {
  const services = useServices();
  const git = useObservable(services.git.state);
  const running = useGitOpsStore((s) => s.running);
  const os = services.app.info.os;
  const now = services.app.info.now();
  // Anchor: the status bar pill (owned by StatusBar, `data-overlay-anchor="branch-menu"`). The menu's bottom sits 6 px
  // above the status bar, so the popover anchors to a 0-size point at the bar's top edge, 2 px left of the pill.
  const [anchor] = useState(() => anchorPoint());
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  if (!git) return null;

  // Selecting an item closes the menu after its action ran. Open branch… and Merge… have already replaced the menu
  // with their own overlay by then, which must stay open.
  const close = () => {
    if (parseLocation(location.hash).overlay === 'branch-menu') setOverlay(null);
  };
  const run = (kind: GitOpKind) => void runGitOperation(services, kind);
  const current = shownBranch(git);
  const label = current.name;
  const items = menuModel(git, now, running?.kind ?? null);
  const disabledKeys = items.filter((i) => i.disabled).map((i) => i.id);

  const onAction = (key: Key) => {
    switch (key) {
      case 'open':
        return setOverlay('branch-picker', { from: 'menu' });
      case 'new':
        close();
        return openBranchDialog({ kind: 'new-branch' });
      case 'delete':
        return setOverlay('branch-picker', { from: 'menu', mode: 'delete' });
      case 'compare':
        // Also while a pull is stopped: the branch being rebased, not the commit HEAD is detached at meanwhile.
        return navigate({ screen: 'compare', base: git.defaultBranch, ...(current.detached ? {} : { compare: current.name }) });
      case 'merge':
        return git.operation ? navigate({ screen: 'merge' }) : setOverlay('merge-start');
      case 'push':
      case 'pull':
      case 'fetch':
        return run(key);
    }
  };

  const byId = new Map(items.map((i) => [i.id, i]));
  const item = (id: MenuKey, extra: { readonly shortcut?: string; readonly hint?: string } = {}) => {
    const m = byId.get(id)!;
    return (
      <MenuItem
        id={id}
        leading={<Lead name={m.icon} />}
        {...(m.meta !== undefined ? { meta: m.meta } : {})}
        {...(extra.shortcut ? { shortcut: extra.shortcut } : {})}
        textValue={m.label}
        // Push, pull and fetch run in place and keep the menu open (Branch.md §4 "Running push / pull / fetch").
        shouldCloseOnSelect={!(id === 'push' || id === 'pull' || id === 'fetch')}
      >
        <span title={extra.hint}>{m.label}</span>
      </MenuItem>
    );
  };

  return (
    <>
      <span ref={anchorRef} aria-hidden="true" className="ge-context-anchor" style={{ left: anchor.left, top: anchor.top }} />
      <Popover
        isOpen
        onOpenChange={(open) => (open ? undefined : close())}
        triggerRef={anchorRef}
        placement="top start"
        offset={6}
        // The board puts the menu 8 px from the window edge (react-aria keeps 12 px by default).
        containerPadding={8}
        width={280}
        // A press on the pill toggles the menu itself (StatusBar); do not close first and reopen.
        shouldCloseOnInteractOutside={(el) => !el.closest?.('[data-overlay-anchor="branch-menu"]')}
        className="ge-branch-menu"
      >
        <AriaMenu
          aria-label={`Branch actions for ${label}`}
          autoFocus="first"
          disabledKeys={disabledKeys}
          onAction={onAction}
          className="ge-menu-list ge-menu-list--header"
          data-testid="overlay-branch-menu"
        >
          {item('open', { shortcut: formatShortcut(os, ['Mod', 'B']) })}
          {item('new')}
          {item('delete')}
          <MenuSeparator />
          {item('compare')}
          {item('merge', { hint: 'Press to merge another branch into this one, or this one into another' })}
          <MenuSeparator />
          {item('push')}
          {item('pull')}
          {item('fetch')}
        </AriaMenu>
      </Popover>
    </>
  );
}

type MenuKey = 'open' | 'new' | 'delete' | 'compare' | 'merge' | 'push' | 'pull' | 'fetch';

export interface BranchMenuItem {
  readonly id: MenuKey;
  readonly icon: IconName;
  readonly label: string;
  readonly meta?: string;
  readonly disabled: boolean;
}

/**
 * The Branch menu's items for a git state (pure; Branch.md §4/§6 copy plus the inferred states):
 * `Push 2 commits` / `Push 1 commit` / `Push` + `Up to date` / `Publish branch` (no upstream) / `Publish again` (the
 * branch was deleted on the remote, Pull meta `Deleted on the remote`); Pull meta `Up to date` / `↓3`; Fetch meta `4 min ago` / `Never`; the running operation shows its progress word; while a merge or rebase
 * runs (FR-GIT-14) Merge… reads `Open merge` (`Open pull` for a rebase GitEdit's pull left at conflicts, `Open rebase`
 * for another tool's) and Pull and Push are disabled ({@link pushPullDisabled}: a push waits for it, as Sync does);
 * detached HEAD disables push and pull; a repository without any remote disables push, pull and fetch (`No remote`).
 * A stopped pull that rebases detaches HEAD too, but
 * the user is still on its branch ({@link shownBranch}): Compare goes by that branch, and Push by its upstream, which
 * git's state keeps meanwhile (so it is not "Publish branch").
 */
export function menuModel(git: GitStateView, now: Date, running: GitOpKind | null): readonly BranchMenuItem[] {
  const upstream = git.upstream && !git.upstream.gone ? git.upstream : null;
  const ahead = upstream?.ahead ?? 0;
  const behind = upstream?.behind ?? 0;
  const current = shownBranch(git);
  const busy = running !== null;
  const disabled = pushPullDisabled(git, busy);
  // A folder made a repository with `git init`: nothing to push to, pull from or fetch from (no "Publish branch").
  const local = git.hasRemote === false;
  // A branch deleted on the remote (a merged pull request, FR-GIT-03): Push publishes it again, Pull has nothing to pull.
  const deleted = git.upstream?.gone === true && git.upstream.deleted === true;
  const pushLabel = local ? 'Push' : deleted ? 'Publish again' : !upstream ? 'Publish branch' : ahead > 0 ? `Push ${plural(ahead, 'commit')}` : 'Push';
  const remoteItems: readonly BranchMenuItem[] = local
    ? [
        { id: 'push', icon: 'arrow-up', label: pushLabel, meta: 'No remote', disabled: true },
        { id: 'pull', icon: 'arrow-down', label: 'Pull', meta: 'No remote', disabled: true },
        { id: 'fetch', icon: 'refresh', label: 'Fetch', meta: 'No remote', disabled: true },
      ]
    : [
        {
          id: 'push',
          icon: 'arrow-up',
          label: pushLabel,
          ...(running === 'push' || running === 'sync' ? { meta: GIT_OP_PROGRESS[running] } : upstream && ahead === 0 ? { meta: 'Up to date' } : {}),
          disabled: disabled.push,
        },
        {
          id: 'pull',
          icon: 'arrow-down',
          label: 'Pull',
          ...(running === 'pull'
            ? { meta: GIT_OP_PROGRESS.pull }
            : git.operation
              ? { meta: `${capitalize(operationNoun(git.operation))} in progress` }
              : deleted
                ? { meta: 'Deleted on the remote' }
                : !upstream
                  ? { meta: 'Not on the remote' }
                  : { meta: behind > 0 ? `↓${behind}` : 'Up to date' }),
          disabled: disabled.pull,
        },
        {
          id: 'fetch',
          icon: 'refresh',
          label: 'Fetch',
          meta: running === 'fetch' ? GIT_OP_PROGRESS.fetch : git.lastFetchedAt ? agoLabel(git.lastFetchedAt, now) : 'Never',
          disabled: busy,
        },
      ];
  return [
    { id: 'open', icon: 'git-branch', label: 'Open branch…', disabled: false },
    { id: 'new', icon: 'plus', label: 'New branch…', disabled: false },
    { id: 'delete', icon: 'trash', label: 'Delete branch…', disabled: false },
    { id: 'compare', icon: 'git-compare', label: `Compare with ${git.defaultBranch}`, disabled: !current.detached && current.name === git.defaultBranch },
    // A pull stopped at conflicts (a rebase) opens in the Merge screen too: "Open pull".
    { id: 'merge', icon: 'git-merge', label: git.operation ? `Open ${operationNoun(git.operation)}` : 'Merge…', disabled: false },
    ...remoteItems,
  ];
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Where the menu anchors: 2 px left of the pill, at the status bar's top edge (board: x 8, bottom 990 of 996). */
function anchorPoint(): { readonly left: number; readonly top: number } {
  if (typeof document === 'undefined') return { left: 8, top: 0 };
  const pill = document.querySelector<HTMLElement>('[data-overlay-anchor="branch-menu"]');
  const bar = pill?.closest('footer') ?? null;
  const p = pill?.getBoundingClientRect();
  const b = bar?.getBoundingClientRect();
  const height = typeof window === 'undefined' ? 0 : window.innerHeight;
  return {
    left: p && p.width > 0 ? Math.max(0, p.left - 2) : 8,
    top: b && b.height > 0 ? b.top : Math.max(0, height - 28),
  };
}
