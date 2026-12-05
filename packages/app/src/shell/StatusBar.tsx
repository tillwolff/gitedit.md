import { useEffect, useState } from 'react';
import { Button as AriaButton } from 'react-aria-components';
import { isAbortError } from '@gitedit/platform';
import { Icon, Spinner, withHint } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import { describeError } from '../services/errors';
import { agoLabel, syncLabel } from '../services/format';
import type { AppServices, GitStateView } from '../services/types';
import { navigate, setOverlay, useLocation } from '../router';
import { useUiStore } from '../store';
import { MergeStatusEntry } from '../screens/merge/MergeStatusEntry';
import { operationNoun } from '../screens/merge/model';
import { ChecksEntry } from '../checks/ChecksEntry';
import { branchSwitchLabel, branchToasts, gitErrorToast, requestSwitchBranch, showGitOutcome, useBranchSwitchStore } from '../dialogs/branch/flow';
import { shownBranch } from '../dialogs/branch/names';
import { combinedRecoveryItems } from '../overlays/recovery/items';
import { openRecovery } from '../overlays/recovery/store';
import '../overlays/recovery/sources';
import { McpStatusEntry } from '../ai/mcp';
import { UpdateStatusEntry } from './UpdateEntry';

/**
 * The status bar (StatusBar.md; FR-GIT-03, FR-GIT-04, FR-GIT-13, FR-EDIT-15, FR-EDIT-16, FR-GIT-09). 28 px, the
 * contextual entry point for branch operations (there is no navigation rail):
 *
 * branch trigger (opens the Branch menu upward, `overlay=branch-menu`) · sync `↑n ↓n` (pull then push) · "Fetched …" ·
 * "Git graph" (FR-GIT-16; pressed while the graph or a commit diff is open) · spacer · kept drafts (NFR-05, D-28: drafts
 * earlier versions kept; only when there are some) · "Update to …" (D-35; only once a new version is downloaded,
 * `UpdateEntry`) · cursor `Ln n, Col n` (Edit/Source) · save state (saved / saving / not saved / read-only; D-36) · divider · checks (FR-CHECK-04: Run checks, progress, problem count; `ChecksEntry`) ·
 * divider · EOL · encoding · "Markdown". A file that is not a page (File screen, diagram viewer) shows no save state and
 * no EOL · encoding · "Markdown".
 *
 * Inputs: `git.state` (branch, ahead/behind, last fetch, syncing) and the UI store (`cursor`, `saveState`,
 * `fileInfo`, set by the page screen). The git entries wait for the git state; the right-hand group (page state,
 * checks, file info) shows at once. The History screen shows "Read-only revision" (route `history`, or any screen
 * that sets `saveState: 'readonly'`). Undesigned states: syncing spins the icon; no upstream shows `—` and "Publish";
 * a branch deleted on the remote shows `—` and "Deleted on the remote", and pressing it switches to the main branch;
 * a failed sync shows a short error in the error colour until the next sync, and the guide's way out (the one-off pulls
 * on pull.ff=only, Review changes, Retry) in a toast; one that stopped at conflicts says so in a
 * toast with "Resolve conflicts" (as Pull in the Branch menu does); while a merge or such a pull is in progress, sync is
 * disabled (no "Publish"; a stopped pull shows the counts of the branch being rebased). While a branch opens, the
 * branch trigger shows a spinner and what the switch is doing ("Opening docs/x…", "Loading the pages of docs/x…") and
 * is disabled.
 */
export function StatusBar() {
  const services = useServices();
  const git = useObservable(services.git.state);
  const { overlay, route } = useLocation();
  const cursor = useUiStore((s) => s.cursor);
  const saveState = useUiStore((s) => s.saveState);
  const fileInfo = useUiStore((s) => s.fileInfo);
  const tick = useTicker(30_000);
  const [syncError, setSyncError] = useState<{ title: string; message: string } | null>(null);
  const now = currentTime(services, tick);
  const save = route.screen === 'history' ? 'readonly' : saveState;
  // A file that is not a page (the File screen, the diagram viewer; D-40) is shown read-only: no save state, line
  // endings, encoding or "Markdown", which would be the page shown before.
  const pageSide = route.screen !== 'file' && route.screen !== 'diagram';
  const switching = useBranchSwitchStore((s) => s.running);

  const branchOpen = overlay === 'branch-menu';
  const sync = (current: GitStateView) => {
    if (current.syncing) return;
    setSyncError(null);
    services.git.sync().result.then(
      (outcome) => {
        setSyncError(null);
        // Stopped at conflicts is no failure, but the user has to hear of it, with the way to resolve them (FR-GIT-07);
        // so do uncommitted edits that overlap what was pulled (both versions are in the page now).
        if (outcome.pulled === 'conflicts' || outcome.pulled === 'overlaps') showGitOutcome(services, 'sync', outcome, current);
      },
      (err: unknown) => {
        if (isAbortError(err)) return;
        const g = describeError(err);
        setSyncError({ title: g.title, message: g.message });
        // The status bar has room for the title only: a guide with a way out (the one-off pulls on pull.ff=only, Review
        // changes for an overlap, Pull then push) offers it in a toast, as Sync in the Branch menu does (Q-18, FR-GIT-03).
        if (g.actions.some((a) => a.id !== 'dismiss' && a.id !== 'copy-details')) branchToasts.show(gitErrorToast(services, err, 'sync'));
      },
    );
  };

  return (
    <footer className="ge-sbar" aria-label="Status">
      {git ? (
        <>
          {withHint(
            <AriaButton
              className={`ge-sbar__btn ge-sbar__branch${branchOpen ? ' is-pressed' : ''}`}
              aria-haspopup="menu"
              aria-expanded={branchOpen}
              aria-label={branchAriaLabel(git)}
              aria-disabled={switching ? true : undefined}
              data-overlay-anchor="branch-menu"
              onPress={() => !switching && setOverlay(branchOpen ? null : 'branch-menu')}
            >
              {switching ? <Spinner size={13} label={branchSwitchLabel(switching)} /> : <Icon name="git-branch" size={13} strokeWidth={2} />}
              <span className="ge-sbar__mono">{shownBranch(git).name}</span>
              <Icon name="chevron-up" size={11} strokeWidth={2.4} />
            </AriaButton>,
            'Press to open the branch menu',
            'top',
          )}
          <span className="ge-sbar__item ge-sbar__switching" aria-live="polite" data-testid="branch-switch-status">
            {switching ? branchSwitchLabel(switching) : null}
          </span>
          {/* FR-GIT-14: way back into a merge in progress (owner: screens/merge). */}
          <MergeStatusEntry />
          {git.hasRemote === false ? (
            // A folder made a repository with `git init`: nothing to sync with, fetch from or publish to.
            <span className="ge-sbar__item" title="This repository is not connected to a remote, so there is nothing to sync with.">
              No remote
            </span>
          ) : (
            <>
              <SyncButton git={git} onSync={() => sync(git)} />
              <FetchedLabel text={git.lastFetchedAt ? `Fetched ${agoLabel(git.lastFetchedAt, now)}` : 'Never fetched'} />
            </>
          )}
          <GraphButton active={route.screen === 'graph' || route.screen === 'commit'} />
          {syncError ? (
            <span className="ge-sbar__item ge-sbar__error" role="alert" title={syncError.message}>
              <Icon name="alert-circle" size={13} strokeWidth={2} />
              {syncError.title}
            </span>
          ) : null}
        </>
      ) : null}
      <span className="ge-sbar__spacer" />
      {/* FR-AI-37: an AI tool connected over MCP (owner: ai/mcp). */}
      <McpStatusEntry />
      <KeptDraftsButton />
      <UpdateStatusEntry />
      {cursor ? <span className="ge-sbar__item ge-sbar__mono">{`Ln ${cursor.line}, Col ${cursor.column}`}</span> : null}
      <span className="ge-sbar__save-slot" aria-live="polite">
        {pageSide ? <SaveIndicator state={save} /> : null}
      </span>
      <span className="ge-sbar__divider" aria-hidden="true" />
      <ChecksEntry />
      {pageSide ? (
        <>
          <span className="ge-sbar__divider" aria-hidden="true" />
          <span className="ge-sbar__item">{fileInfo?.eolLabel ?? 'LF'}</span>
          <span className="ge-sbar__item">{fileInfo?.encodingLabel ?? 'UTF-8'}</span>
          <span className="ge-sbar__item ge-sbar__filetype">Markdown</span>
        </>
      ) : null}
    </footer>
  );
}

function SyncButton({ git, onSync }: { readonly git: GitStateView; readonly onSync: () => void }) {
  const services = useServices();
  const upstream = git.upstream && !git.upstream.gone ? git.upstream : null;
  // A merge or a pull stopped at conflicts (FR-GIT-14): syncing waits until it is finished. A stopped pull keeps the
  // upstream of the branch being rebased, with that branch's counts; there is nothing to publish meanwhile.
  if (git.operation) {
    const noun = operationNoun(git.operation);
    return withHint(
      <AriaButton className="ge-sbar__btn" aria-label={`Sync waits until the ${noun} is finished`} aria-disabled>
        <Icon name="refresh" size={13} strokeWidth={2} />
        <span className="ge-sbar__mono">{upstream ? syncLabel(upstream.ahead, upstream.behind) : '—'}</span>
      </AriaButton>,
      `Finish or cancel the ${noun} first`,
      'top',
    );
  }
  // A branch deleted on the remote (a merged pull request, FR-GIT-03): it is not "not on the remote yet"; the way on is
  // the main branch (publishing it again stays in the Branch menu, "Publish again").
  const main = git.defaultBranch;
  if (git.upstream?.gone && git.upstream.deleted && shownBranch(git).name !== main) {
    return withHint(
      <AriaButton
        className="ge-sbar__btn"
        aria-label={`This branch was deleted on the remote. Switch to ${main}`}
        onPress={() => void requestSwitchBranch(services, main)}
      >
        <Icon name="refresh" size={13} strokeWidth={2} />
        <span className="ge-sbar__mono">—</span>
        <span>Deleted on the remote</span>
      </AriaButton>,
      `Press to switch to ${main}`,
      'top',
    );
  }
  const label = upstream ? syncAriaLabel(upstream.ahead, upstream.behind) : 'This branch is not on the remote yet. Publish it now';
  return withHint(
    <AriaButton className="ge-sbar__btn" aria-label={label} aria-disabled={git.syncing || undefined} data-syncing={git.syncing || undefined} onPress={onSync}>
      <Icon name="refresh" size={13} strokeWidth={2} className={git.syncing ? 'ge-sbar__spin' : undefined} />
      <span className="ge-sbar__mono">{upstream ? syncLabel(upstream.ahead, upstream.behind) : '—'}</span>
      {upstream ? null : <span>Publish</span>}
    </AriaButton>,
    upstream ? 'Press to push and pull now' : 'Press to publish this branch',
    'top',
  );
}

/**
 * "Fetched 4 min ago": the one entry that gives way (ellipsis, full text as its tooltip) when a narrow window cannot fit
 * every entry, so the buttons on the right (checks, Run again, Cancel) stay whole.
 */
function FetchedLabel({ text }: { readonly text: string }) {
  return (
    <span className="ge-sbar__item ge-sbar__fetched" title={text}>
      {text}
    </span>
  );
}

/** The git graph entry (FR-GIT-16; there is no navigation rail). */
function GraphButton({ active }: { readonly active: boolean }) {
  return withHint(
    <AriaButton
      className={`ge-sbar__btn${active ? ' is-pressed' : ''}`}
      aria-current={active ? 'page' : undefined}
      data-testid="open-git-graph"
      onPress={() => navigate({ screen: 'graph' })}
    >
      <Icon name="git-graph" size={13} strokeWidth={2} />
      <span>Git graph</span>
    </AriaButton>,
    'Press to open the git graph of all branches',
    'top',
  );
}

/**
 * Drafts that an earlier version kept (NFR-05, D-28, D-36: nothing writes drafts any more; not on the board): "2 kept
 * drafts" opens "Recover unsaved changes". Hidden when there are none.
 */
function KeptDraftsButton() {
  const services = useServices();
  const [items$] = useState(() => combinedRecoveryItems(services));
  const items = useObservable(items$);
  if (items.length === 0) return null;
  const label = items.length === 1 ? '1 kept draft' : `${items.length} kept drafts`;
  return withHint(
    <AriaButton className="ge-sbar__btn" aria-label={`${label}. Review unsaved changes`} data-testid="kept-drafts" onPress={() => openRecovery()}>
      <Icon name="history" size={13} strokeWidth={2} />
      <span>{label}</span>
    </AriaButton>,
    'Press to review the changes an earlier version kept as drafts',
    'top',
  );
}

/**
 * Exactly one save state (StatusBar.md §2 "Save state", D-36): every edit is written to the working tree as it is made,
 * so the page is "Saved to working tree" unless a write failed ("Not saved", the page says why) or a slow disk keeps
 * the last change from it for longer than a write should take ("Saving…", as in the diagram editor; a write that keeps
 * up never shows it). "Saving…" shows while the user types: its spinner stands still, so nothing animates on screen and
 * keystrokes are not drawn a frame later.
 */
export function SaveIndicator({ state }: { readonly state: 'saved' | 'saving' | 'failed' | 'readonly' }) {
  if (state === 'failed')
    return (
      <span className="ge-sbar__item ge-sbar__save is-failed" role="status">
        <Icon name="alert-circle" size={13} strokeWidth={2} />
        Not saved
      </span>
    );
  if (state === 'saving')
    return (
      <span className="ge-sbar__item ge-sbar__save is-saving" data-testid="save-saving">
        <Spinner size={13} label="Saving" still />
        Saving…
      </span>
    );
  if (state === 'readonly')
    return (
      <span className="ge-sbar__item ge-sbar__save is-readonly">
        <Icon name="lock" size={13} strokeWidth={2} />
        Read-only revision
      </span>
    );
  return (
    <span className="ge-sbar__item ge-sbar__save">
      <Icon name="check" size={13} strokeWidth={2.2} />
      Saved to working tree
    </span>
  );
}

/**
 * `Branch docs/deploy-guide. Open branch menu` (StatusBar.md §6); detached HEAD names the commit, but not while a pull
 * or rebase is stopped: the user is still on the branch being rebased.
 */
export function branchAriaLabel(git: Pick<GitStateView, 'branch' | 'headShortSha' | 'operation'>): string {
  const shown = shownBranch(git);
  return shown.detached ? `Detached at ${shown.name}. Open branch menu` : `Branch ${shown.name}. Open branch menu`;
}

/** `2 commits to push, 0 to pull. Sync now` (singular for 1). */
export function syncAriaLabel(ahead: number, behind: number): string {
  return `${ahead} commit${ahead === 1 ? '' : 's'} to push, ${behind} to pull. Sync now`;
}

/** Re-renders every `ms` so relative times ("Fetched 4 min ago") stay current. */
function useTicker(ms: number): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), ms);
    return () => clearInterval(id);
  }, [ms]);
  return tick;
}

/** Reads the service clock; `tick` makes the dependency explicit for the React Compiler. */
function currentTime(services: AppServices, tick: number): Date {
  void tick;
  return services.app.info.now();
}
