import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { isAbortError } from '@gitedit/platform';
import { Button, Chip, DialogFooter, DialogHeader, EmptyState, Icon, KeyHint, KeyHintBar, Modal, Spinner, cx } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../services/context';
import { describeError, keptStashOf } from '../services/errors';
import type { BranchListItem, BranchListView } from '../services/types';
import { setOverlay } from '../router';
import {
  LocalChangesChoice,
  branchSyncLabel,
  createBranch,
  hasWork,
  openBranchDialog,
  openBranchHere,
  openBranchWorktree,
  PutBackButton,
  switchBranch,
  useBranchNameCheck,
  useBranchSwitchStore,
  whenLabel,
  withoutRemote,
  type BranchSwitchFailure,
} from '../dialogs/branch';
import './branch-overlays.css';

export type BranchPickerMode = 'open' | 'choose' | 'delete';

export interface BranchPickerProps {
  /**
   * `open` (default; BranchPicker board): switch to the picked branch (FR-GIT-04) with the carry / stash choice,
   * create one from the empty state, delete branches (Del, the row's trash button).
   * `choose` (MergeStart's From / Into cards): only pick a name; the primary action reads `Use {branch}` and calls
   * {@link BranchPickerProps.onChoose}. No carry-over band, no create, no delete; the current branch is selectable.
   * `delete` (BranchDelete board; Branch menu "Delete branch…"): `Delete a branch`, no Recent section, no carry-over
   * band, no create; ↵ or the red `Delete {branch}` asks to confirm; a branch that cannot be deleted says why.
   */
  readonly mode?: BranchPickerMode;
  /** Dialog title. Default `Open branch` / `Choose a branch`. */
  readonly title?: string;
  /** Primary verb in `choose` mode (default `Use`): `Use main`. */
  readonly actionVerb?: string;
  /** `choose` mode: the picked branch (local name, or `origin/…` for a remote one) and its row. */
  readonly onChoose?: (name: string, item: BranchListItem) => void;
  /** After a successful switch/create (open mode) or a choice: closes the picker. */
  readonly onClose: () => void;
  /** Close button, Cancel and Esc (default {@link BranchPickerProps.onClose}); the board goes back to the Branch menu. */
  readonly onCancel?: () => void;
  /** `choose` mode: the name highlighted first (e.g. the card's current value). */
  readonly initialPick?: string;
  /** Names not offered (e.g. the other side of a merge). */
  readonly exclude?: readonly string[];
}

type SectionKey = 'recent' | 'local' | 'remote';

interface PickerOption {
  readonly key: string;
  readonly section: SectionKey;
  readonly item: BranchListItem;
}

interface PickerSection {
  readonly key: SectionKey;
  readonly title: string;
  readonly note?: string;
  readonly options: readonly PickerOption[];
}

/**
 * The picker's sections for a query (BranchPicker.md §4): Recent (only without a query), Local branches, Remote
 * branches (note `Opening one makes a local copy`); case-insensitive substring match on the name; empty sections
 * are dropped. The same branch in Recent and Local are different options (`recent:main`, `local:main`).
 */
export function pickerSections(
  list: BranchListView,
  query: string,
  o: { readonly mode?: BranchPickerMode; readonly exclude?: ReadonlySet<string> } = {},
): PickerSection[] {
  const q = query.trim().toLowerCase();
  const keep = (b: BranchListItem) => !o.exclude?.has(b.name) && b.name.toLowerCase().includes(q);
  const opts = (key: SectionKey, items: readonly BranchListItem[]) => items.filter(keep).map((item) => ({ key: `${key}:${item.name}`, section: key, item }));
  const sections: PickerSection[] = [
    { key: 'recent', title: 'Recent', options: q || o.mode === 'delete' ? [] : opts('recent', list.recent) },
    { key: 'local', title: 'Local branches', options: opts('local', list.local) },
    {
      key: 'remote',
      title: 'Remote branches',
      ...(o.mode === 'choose' ? {} : { note: o.mode === 'delete' ? 'Deleted for everyone' : 'Opening one makes a local copy' }),
      options: opts('remote', list.remote),
    },
  ];
  return sections.filter((s) => s.options.length > 0);
}

/**
 * Open branch · picker (design-specs/BranchPicker.md; FR-GIT-04, FR-GIT-05, FR-EDIT-15, NFR-05, NFR-11). A modal
 * 580 wide, 110 px from the top: header (`Open branch`, `Now on docs/deploy-guide`, close), the search field (caret
 * stays there; ↑/↓ move the highlighted option across sections, ↵ opens it, Esc cancels), the 500 px branch list
 * (rows: name, `Current` chip, `protected` marker, `↑2 ↓0`, when), the carry-over band when there are uncommitted
 * changes (the open pages' edits among them: they are on disk as they are made, D-36), and the footer (key hints,
 * Cancel, `Open {branch}` / `Already on this branch` / `Open branch`).
 *
 * Opening closes the picker at once (the switch shows its progress app-wide: shell progress bar, dimmed content, status
 * bar) and checks out with the chosen policy (`carry` / `stash`; the checkout writes pending page edits first); a
 * remote row creates the local tracking branch. A failed switch reopens the picker with the same branch picked and the failure inline above
 * the footer (with Retry for locks and network); when git cannot carry the changes it switches the choice to stash. Nothing matches → `Create branch “…” from {current}` (↵).
 * Branches other than the current and protected ones can be deleted: the row's trash button or Del with the caret at
 * the end of the search text (confirmation dialog). A remote row is deleted on the remote, except the remote's default
 * branch. `mode: 'delete'` makes deleting the picker's action (BranchDelete board).
 *
 * Not on the board: a local branch checked out in another folder of the repository (a git worktree) is marked
 * `other folder`. git keeps a branch in one folder at a time, so opening it switches this window to that folder (the
 * carry-over band gives way to a note: changes stay in the folder they were made in); deleting it removes that folder
 * first (the confirmation says so). When that folder was deleted, the failure offers `Open it here` (git forgets the
 * missing folder, then the branch opens in this one), and deleting the branch forgets it too.
 */
export function BranchPicker({ mode = 'open', title, actionVerb = 'Use', onChoose, onClose, onCancel, initialPick, exclude }: BranchPickerProps) {
  const services = useServices();
  const git = useObservable(services.git.state);
  const branches = useQuery(
    () => services.git.branches(),
    [],
    (i) => i.scope === 'branches',
  );
  const wip = useQuery(() => (mode === 'open' ? services.git.workInProgress() : Promise.resolve(null)), [mode]);
  // A switch that failed after this picker closed (it reopens with that state; cleared once shown).
  const [reopened] = useState(() => (mode === 'open' ? useBranchSwitchStore.getState().failure : null));
  const reopenedView = reopened ? failureView(reopened.error, reopened.item) : null;
  const [query, setQuery] = useState(reopened?.query ?? '');
  const [pick, setPick] = useState<string | null>(reopened?.pickKey ?? null);
  const [carry, setCarry] = useState<'carry' | 'stash'>(reopenedView?.dirty ? 'stash' : (reopened?.localChanges ?? 'carry'));
  const [carryBlocked, setCarryBlocked] = useState(reopenedView?.dirty ?? false);
  const [busy, setBusy] = useState(false);
  // `retry: 'picked'` (a reopened failure) opens the picked branch again with the current choice.
  const [failure, setFailure] = useState<{
    readonly message: string;
    readonly retry: (() => void) | 'picked' | null;
    readonly retryLabel?: string;
    readonly openHere?: boolean;
    /** The error itself, for Put my changes back when its changes are kept in a stash entry (FR-GIT-04). */
    readonly cause?: unknown;
  } | null>(
    reopenedView
      ? {
          message: reopenedView.message,
          cause: reopened?.error,
          retry: reopenedView.retryable ? 'picked' : null,
          ...(reopenedView.retryLabel ? { retryLabel: reopenedView.retryLabel } : {}),
          ...(reopenedView.openHere ? { openHere: true } : {}),
        }
      : null,
  );
  const mounted = useRef(true);
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(() => new Set());
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const cancel = onCancel ?? onClose;

  const list = branches.status === 'ready' ? branches.value : null;
  const hidden = new Set([...(exclude ?? []), ...deleted]);
  const sections = list ? pickerSections(list, query, { mode, exclude: hidden }) : [];
  const options = sections.flatMap((s) => s.options);
  const current = list?.current ?? git?.branch ?? null;
  /** Why a branch cannot be deleted (shown in `delete` mode), `null` when it can. */
  const undeletable = (o: PickerOption): string | null => {
    const b = o.item;
    if (b.kind === 'remote') {
      const remote = b.remote ?? '';
      const short = remote ? b.name.slice(remote.length + 1) : b.name;
      if (short === list?.defaultBranch) return `${short} is the main branch of ${remote}. It cannot be deleted here.`;
      return b.isProtected ? `${short} is protected on ${remote}. It cannot be deleted here.` : null;
    }
    if (b.name === current) return `You are on ${b.name}. Open another branch to delete this one.`;
    if (b.isProtected) return `${b.name} is protected. It cannot be deleted here.`;
    if (b.worktree?.main && !b.worktree.missing)
      return `${b.name} is open in the repository's main folder, ${b.worktree.displayPath}. Open another branch there to delete this one.`;
    return null;
  };
  const defaultPick = !list
    ? null
    : mode === 'choose' && initialPick
      ? (options.find((o) => o.item.name === initialPick)?.key ?? null)
      : mode === 'delete'
        ? (options.find((o) => !undeletable(o))?.key ?? null)
        : (options.find((o) => o.section === 'recent')?.key ?? options.find((o) => !o.item.isCurrent)?.key ?? null);
  // Before the user picks anything the board highlights the first Recent branch; a picked row that is filtered out
  // leaves nothing picked (`Open branch`, disabled).
  const pickedKey = pick ?? (query.trim() ? null : defaultPick);
  const picked = options.find((o) => o.key === pickedKey) ?? null;
  const pickedIndex = picked ? options.indexOf(picked) : -1;
  const isCurrent = !!picked && picked.item.kind === 'local' && picked.item.name === current;
  // Checked out in another folder: opening it switches this window to that folder.
  const pickedWorktree = mode === 'open' && !isCurrent ? (picked?.item.worktree ?? null) : null;
  const pickedReason = mode === 'delete' && picked ? undeletable(picked) : null;
  const work = wip.status === 'ready' ? wip.value : null;
  const empty = list !== null && options.length === 0 && query.trim() !== '';
  const createName = query.trim();
  const nameCheck = useBranchNameCheck(services, empty && mode === 'open' ? createName : '', { existing: list?.local.map((b) => b.name) ?? [] });
  const canCreate = empty && mode === 'open' && !busy && !nameCheck.problem && !nameCheck.checking;
  const deletable = (o: PickerOption | null) => mode !== 'choose' && !!o && !undeletable(o);
  const optionId = (key: string) => `${listboxId}-${key.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  useEffect(() => {
    mounted.current = true;
    if (reopened) useBranchSwitchStore.setState((s) => (s.failure === reopened ? { failure: null } : s));
    return () => {
      mounted.current = false;
    };
  }, [reopened]);
  useEffect(() => {
    if (!picked) return;
    document.getElementById(optionId(picked.key))?.scrollIntoView?.({ block: 'nearest' });
    // optionId derives from the stable listbox id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked?.key]);

  /**
   * Shows a failed switch: inline while the picker is still open, else by reopening it with the same branch, query
   * and local-changes choice ({@link useBranchSwitchStore}`.failure`).
   */
  const fail = (err: unknown, retry: () => void, reopen: Omit<BranchSwitchFailure, 'error' | 'localChanges'>) => {
    if (isAbortError(err)) {
      if (mounted.current) setBusy(false);
      return;
    }
    if (!mounted.current) {
      useBranchSwitchStore.setState({ failure: { ...reopen, localChanges: carry, error: err } });
      setOverlay('branch-picker');
      return;
    }
    const v = failureView(err, reopen.item);
    if (v.dirty) {
      setCarryBlocked(true);
      setCarry('stash');
    }
    const item = reopen.item;
    const again = v.openHere && item ? () => void openHere(item, reopen.pickKey) : retry;
    setFailure({
      message: v.message,
      retry: v.retryable ? again : null,
      ...(v.retryLabel ? { retryLabel: v.retryLabel } : {}),
      ...(v.openHere ? { openHere: true } : {}),
      cause: err,
    });
    setBusy(false);
  };

  /** A branch checked out in another folder (git worktree): this window switches to that folder. */
  const openWorktree = async (o: PickerOption, worktree: NonNullable<BranchListItem['worktree']>) => {
    setBusy(true);
    setFailure(null);
    onClose();
    try {
      await openBranchWorktree(services, o.item.name, worktree);
      if (mounted.current) setBusy(false);
    } catch (err) {
      fail(err, () => void openWorktree(o, worktree), { pickKey: o.key, item: o.item });
    }
  };

  /** The folder that had the branch checked out is gone: git forgets it, then the branch opens in this folder. */
  const openHere = async (item: BranchListItem, pickKey: string | null) => {
    setBusy(true);
    setFailure(null);
    onClose();
    try {
      await openBranchHere(services, item.name, { localChanges: carry, wip: work });
    } catch (err) {
      fail(err, () => void openHere(item, pickKey), { pickKey });
    }
  };

  const activate = async (o: PickerOption | null = picked) => {
    if (!o || busy) return;
    if (mode === 'delete') return askDelete(o);
    if (mode === 'choose') {
      onChoose?.(o.item.name, o.item);
      onClose();
      return;
    }
    if (o.item.kind === 'local' && o.item.name === current) return;
    if (o.item.worktree) return openWorktree(o, o.item.worktree);
    setBusy(true);
    setFailure(null);
    // Close at once: the switch shows its progress app-wide (AppShell, StatusBar) instead of a waiting dialog.
    onClose();
    try {
      await switchBranch(services, o.item.name, { localChanges: carry, wip: work });
    } catch (err) {
      fail(err, () => void activate(o), { pickKey: o.key });
    }
  };

  const create = async () => {
    if (!canCreate) return;
    setBusy(true);
    setFailure(null);
    onClose();
    try {
      await createBranch(services, { name: createName, checkout: true, localChanges: carry }, { wip: work });
    } catch (err) {
      fail(err, () => void create(), { pickKey: null, query: createName });
    }
  };

  const askDelete = (o: PickerOption | null) => {
    if (!o || !deletable(o)) return;
    openBranchDialog({
      kind: 'delete',
      branch: o.item,
      onDeleted: (name) => {
        setDeleted((d) => new Set([...d, name]));
        setPick(null);
        branches.refresh();
        inputRef.current?.focus();
      },
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!options.length) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const from = pickedIndex < 0 ? (step > 0 ? -1 : 0) : pickedIndex;
      setPick(options[(from + step + options.length) % options.length]!.key);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (empty && mode === 'open') void create();
      else void activate();
    } else if (e.key === 'Delete' && deletable(picked)) {
      const el = e.currentTarget;
      if (el.selectionStart === el.value.length && el.selectionEnd === el.value.length) {
        e.preventDefault();
        askDelete(picked);
      }
    }
  };

  // A reopened failure: open the picked branch again, or here when its worktree folder is gone.
  const retryPicked = () => void (reopenedView?.openHere && reopened?.item ? openHere(reopened.item, reopened.pickKey) : activate());

  const primaryLabel = busy
    ? mode === 'open'
      ? 'Opening…'
      : `${actionVerb}…`
    : !picked
      ? mode === 'open'
        ? 'Open branch'
        : mode === 'delete'
          ? 'Delete branch'
          : `${actionVerb} branch`
      : mode === 'choose'
        ? `${actionVerb} ${picked.item.name}`
        : mode === 'delete'
          ? `Delete ${picked.item.name}`
          : isCurrent
            ? 'Already on this branch'
            : `Open ${withoutRemote(picked.item.name)}`;
  const now = services.app.info.now();
  const heading = title ?? (mode === 'open' ? 'Open branch' : mode === 'delete' ? 'Delete a branch' : 'Choose a branch');

  return (
    <Modal isOpen onOpenChange={(open) => (open ? undefined : cancel())} width={580} top={110} className="ge-branch-picker" aria-label={heading}>
      <div data-testid="overlay-open-branch" className="ge-branch-picker__frame">
        <DialogHeader title={heading}>
          {current ? (
            <span className="ge-branch-picker__now">
              Now on <span className="ge-branch-picker__mono">{current}</span>
            </span>
          ) : null}
        </DialogHeader>
        <div className="ge-branch-picker__search">
          <label className="ge-search ge-search--large">
            <Icon name="search" size={16} strokeWidth={1.9} />
            <span className="ge-visually-hidden">Find a branch</span>
            <input
              ref={inputRef}
              autoFocus
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls={listboxId}
              aria-autocomplete="list"
              aria-activedescendant={picked ? optionId(picked.key) : empty && mode === 'open' ? `${listboxId}-create` : undefined}
              placeholder="Find a branch"
              className="ge-search__input"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setFailure(null);
              }}
              onKeyDown={onKeyDown}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
        </div>
        <div role="listbox" id={listboxId} aria-label="Branches" aria-busy={branches.status === 'loading' || busy} className="ge-branch-picker__list">
          {branches.status === 'loading' && !list ? (
            <div className="ge-branch-picker__loading">
              <Spinner label="Loading branches" />
              <span>Loading branches…</span>
            </div>
          ) : null}
          {branches.status === 'error' && !list ? (
            <div role="alert" className="ge-branch-picker__alert">
              <span>{describeError(branches.error).message}</span>
              <Button size={28} onPress={() => branches.refresh()}>
                Retry
              </Button>
            </div>
          ) : null}
          {sections.map((s) => (
            <div key={s.key} role="group" aria-labelledby={`${listboxId}-${s.key}`} className="ge-branch-picker__section">
              <div role="presentation" id={`${listboxId}-${s.key}`} className="ge-listbox-section__header ge-listbox-section__header--picker">
                <span>{s.title}</span>
                {s.note ? <span className="ge-listbox-section__note">{s.note}</span> : null}
              </div>
              {s.options.map((o) => (
                <BranchRow
                  key={o.key}
                  id={optionId(o.key)}
                  option={o}
                  active={o.key === picked?.key}
                  current={o.item.kind === 'local' && o.item.name === current}
                  when={whenLabel(o.item, now)}
                  deletable={deletable(o)}
                  onPick={() => {
                    setPick(o.key);
                    setFailure(null);
                    inputRef.current?.focus();
                  }}
                  onOpen={() => void activate(o)}
                  onDelete={() => askDelete(o)}
                />
              ))}
            </div>
          ))}
          {empty ? (
            <div className="ge-branch-picker__empty">
              <EmptyState variant="picker">No branch matches “{createName}”.</EmptyState>
              {mode === 'open' ? (
                <>
                  <div
                    role="option"
                    id={`${listboxId}-create`}
                    aria-selected="true"
                    aria-disabled={!canCreate || undefined}
                    tabIndex={-1}
                    className={cx('ge-empty-action ge-branch-picker__create', !canCreate && 'is-disabled')}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void create()}
                    onKeyDown={(e) => e.key === 'Enter' && void create()}
                  >
                    <Icon name="plus" size={15} strokeWidth={2.2} />
                    <span>
                      Create branch “{createName}” from {current ?? 'this commit'}
                    </span>
                  </div>
                  {nameCheck.problem ? <p className="ge-branch-picker__problem">{nameCheck.problem}</p> : null}
                </>
              ) : null}
            </div>
          ) : null}
        </div>
        {pickedReason ? (
          <div className="ge-branch-picker__worktree" data-testid="branch-undeletable-note">
            <Icon name="lock" size={15} strokeWidth={2} />
            <span>{pickedReason}</span>
          </div>
        ) : pickedWorktree && !failure?.openHere ? (
          <div className="ge-branch-picker__worktree" data-testid="branch-worktree-note">
            <Icon name="folder" size={15} strokeWidth={2} />
            <span>
              {picked!.item.name} is checked out in <span className="ge-branch-picker__mono">{pickedWorktree.displayPath}</span>. Opening it switches to that
              folder; changes stay in the folder you made them in.
            </span>
          </div>
        ) : mode === 'open' && hasWork(work) ? (
          <LocalChangesChoice wip={work} value={carry} onChange={setCarry} carryDisabled={carryBlocked} />
        ) : null}
        {failure ? (
          <div role="alert" className="ge-branch-picker__failure">
            <Icon name="alert-circle" size={15} strokeWidth={2} />
            <span className="ge-grow">{failure.message}</span>
            <PutBackButton
              error={failure.cause}
              onBack={() => {
                setFailure(null);
                // The button leaves with the row: back to the search field (NFR-11).
                inputRef.current?.focus();
              }}
            />
            {failure.retry ? (
              <Button size={28} onPress={failure.retry === 'picked' ? retryPicked : failure.retry}>
                {failure.retryLabel ?? 'Retry'}
              </Button>
            ) : null}
          </div>
        ) : null}
        <DialogFooter
          start={
            <KeyHintBar size="inline">
              <KeyHint keys="↑↓">Choose</KeyHint>
              <KeyHint keys="↵">{mode === 'delete' ? 'Delete' : empty ? 'Create' : mode === 'open' ? 'Open' : actionVerb}</KeyHint>
              {mode === 'open' && deletable(picked) ? <KeyHint keys="Del">Delete</KeyHint> : null}
            </KeyHintBar>
          }
        >
          <Button size={36} onPress={cancel}>
            Cancel
          </Button>
          <Button
            size={36}
            variant={mode === 'delete' ? 'danger' : 'primary'}
            isDisabled={busy || !picked || (mode === 'open' && isCurrent) || (mode === 'delete' && !deletable(picked))}
            onPress={() => void activate()}
          >
            {primaryLabel}
          </Button>
        </DialogFooter>
      </div>
    </Modal>
  );
}

/**
 * How the picker shows a failed switch: `dirty` = git cannot carry the changes (only stashing opens the branch);
 * `openHere` = the folder that has `item` checked out is gone, so the action opens it in this folder instead.
 */
function failureView(
  err: unknown,
  item?: BranchListItem,
): { readonly message: string; readonly retryable: boolean; readonly dirty: boolean; readonly openHere?: boolean; readonly retryLabel?: string } {
  const g = describeError(err);
  // Changes set aside and kept in a stash entry say so (and offer to put them back) instead.
  if (g.code === 'DIRTY_WORKTREE' && !keptStashOf(err))
    return { message: 'Your changes cannot come along: that branch changed the same files. Stash them here to open it clean.', retryable: false, dirty: true };
  if (item?.worktree && g.code === 'NOT_FOUND')
    return {
      message: `${item.name} was checked out in ${item.worktree.displayPath}, but that folder is gone. Open it here instead.`,
      retryable: true,
      dirty: false,
      openHere: true,
      retryLabel: 'Open it here',
    };
  return { message: g.message, retryable: g.actions.some((a) => a.id === 'retry') || g.code === 'LOCKED', dirty: false };
}

function BranchRow({
  id,
  option,
  active,
  current,
  when,
  deletable,
  onPick,
  onOpen,
  onDelete,
}: {
  readonly id: string;
  readonly option: PickerOption;
  readonly active: boolean;
  readonly current: boolean;
  readonly when: string;
  readonly deletable: boolean;
  readonly onPick: () => void;
  readonly onOpen: () => void;
  readonly onDelete: () => void;
}) {
  const b = option.item;
  return (
    <div
      id={id}
      role="option"
      aria-selected={active}
      tabIndex={-1}
      className={cx('ge-option ge-option--branch ge-branch-row', active && 'is-active')}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
      onKeyDown={(e) => e.key === 'Enter' && onOpen()}
      onDoubleClick={onOpen}
      data-branch={b.name}
    >
      <Icon name="git-branch" size={15} strokeWidth={2} className="ge-option__icon" />
      <span className="ge-branch-row__name">
        <span className="ge-branch-row__label">{b.name}</span>
        {current ? <Chip variant="label">Current</Chip> : null}
        {b.isProtected ? (
          <span className="ge-branch-row__protected" title="Protected: changes start a new branch">
            <Icon name="lock" size={12} strokeWidth={2} />
            protected
          </span>
        ) : null}
        {b.worktree && !current ? (
          <span className="ge-branch-row__worktree" title={`Checked out in ${b.worktree.displayPath}: opening it switches to that folder`}>
            <Icon name="folder" size={12} strokeWidth={2} />
            other folder
          </span>
        ) : null}
      </span>
      <span className="ge-branch-row__sync">{branchSyncLabel(b)}</span>
      <span className="ge-branch-row__when">{when}</span>
      {deletable ? (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          className="ge-branch-row__delete"
          title={`Press to delete ${b.name}`}
          onClick={(e) => {
            e.stopPropagation();
            onDelete();
          }}
        >
          <Icon name="trash" size={14} strokeWidth={1.9} />
        </button>
      ) : null}
    </div>
  );
}
