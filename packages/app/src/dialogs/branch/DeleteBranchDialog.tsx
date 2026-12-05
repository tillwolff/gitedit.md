import { useEffect, useRef, useState } from 'react';
import { isAbortError } from '@gitedit/platform';
import { Button, Checkbox, DialogBody, DialogFooter, DialogHeader, Modal } from '@gitedit/ui';
import { useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import { plural } from '../../services/format';
import type { BranchListItem } from '../../services/types';
import { branchToasts } from './flow';

/**
 * Delete branch confirmation (FR-GIT-04 delete; NFR-05: destructive actions are confirmed). `role="alertdialog"`,
 * focus on Cancel, red primary button.
 *
 * A local branch, in two steps:
 * 1. `Delete branch “docs/adr-template”?` — removes the local branch; a branch with unpushed commits says so. When it
 *    tracks a branch of the same name on the remote, `Also delete it on origin` (off by default) deletes that one too.
 * 2. When git refuses because its commits are not merged anywhere (`CONFLICT`, `details.reason = 'unmerged'`):
 *    explains that they would be lost and offers `Delete anyway` (force).
 * If the local branch is gone but the remote one could not be deleted (offline, no permission), the dialog stays open
 * with the reason and `Try again` deletes only the remote branch.
 *
 * A branch checked out in another folder of the repository (a git worktree) can only go with that folder: the dialog
 * names it and `Remove folder and delete` removes it (`git.deleteBranch` with `removeWorktree`). git checks the commits
 * first, so `Its commits are not merged anywhere` comes before anything is removed; a folder with uncommitted or
 * untracked files asks again (`Its folder has changes that are not committed`, `Remove anyway`); a folder another
 * window shows, or a locked one, is refused with the reason. A folder that is already gone is not mentioned: deleting
 * the branch forgets it. Cancel stops a delete that is still removing a large folder.
 *
 * With `Also delete it on origin`, the upstream does not count as a merge (`withUpstream`): commits that are only on
 * the branch and its upstream ask first.
 *
 * A remote branch (`kind: 'remote'`, `origin/docs/api-reference`): `Delete “docs/api-reference” on origin?`, deleted for
 * everyone who works on the repository (`git.deleteRemoteBranch`).
 *
 * The current branch, protected branches and the remote's default branch never get here (the picker does not offer them).
 */
export function DeleteBranchDialog({
  branch,
  onDeleted,
  onClose,
}: {
  readonly branch: Pick<BranchListItem, 'name' | 'ahead' | 'behind' | 'isProtected'> &
    Partial<Pick<BranchListItem, 'kind' | 'remote' | 'remoteCopy' | 'worktree'>>;
  readonly onDeleted?: (name: string) => void;
  readonly onClose: () => void;
}) {
  const services = useServices();
  const isRemote = branch.kind === 'remote';
  // The remote and its branch: the row's own for a remote row, the vetted same-named upstream for a local one.
  const remoteCopy = isRemote ? (branch.remote ? { name: branch.name, remote: branch.remote } : null) : (branch.remoteCopy ?? null);
  const remote = remoteCopy?.remote ?? '';
  const shortName = isRemote && remote ? branch.name.slice(remote.length + 1) : branch.name;
  // The other folder the branch is checked out in, while it exists (never the main folder: the picker does not offer it).
  const folder = !isRemote && branch.worktree && !branch.worktree.missing && !branch.worktree.main ? branch.worktree : null;
  const [alsoRemote, setAlsoRemote] = useState(false);
  // git refused because the folder has uncommitted or untracked files: the next try forces.
  const [dirtyFolder, setDirtyFolder] = useState(false);
  const [unmerged, setUnmerged] = useState(false);
  // Cancel stops a delete that is still removing a (large) folder.
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  // The local branch is deleted; only the remote one is left (its deletion failed).
  const [localGone, setLocalGone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ahead = branch.ahead ?? 0;
  const remoteOnly = isRemote || localGone;

  const done = (title: string) => {
    branchToasts.show({ title, tone: 'success' });
    onDeleted?.(branch.name);
    onClose();
  };

  const deleteRemote = async (): Promise<boolean> => {
    try {
      await services.git.deleteRemoteBranch(remoteCopy!.name).result;
      return true;
    } catch (err) {
      setError(describeError(err).message);
      return false;
    }
  };

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    if (remoteOnly) {
      if (await deleteRemote()) done(isRemote ? `Deleted ${shortName} on ${remote}` : `Deleted ${branch.name} here and on ${remote}`);
      else setBusy(false);
      return;
    }
    // One call checks everything (unmerged commits, then the folder) before it removes anything.
    const ac = new AbortController();
    running.current = ac;
    const withUpstream = alsoRemote && !!remoteCopy;
    try {
      await services.git.deleteBranch(branch.name, {
        ...(unmerged ? { force: true } : {}),
        ...(withUpstream ? { withUpstream: true } : {}),
        ...(folder ? { removeWorktree: true } : {}),
        ...(folder && dirtyFolder ? { forceWorktree: true } : {}),
        signal: ac.signal,
      });
    } catch (err) {
      if (isAbortError(err)) return;
      const g = describeError(err);
      const reason = (err as { details?: { reason?: unknown } } | null)?.details?.reason;
      if (!unmerged && g.code === 'CONFLICT' && reason === 'unmerged') setUnmerged(true);
      else if (!dirtyFolder && g.code === 'CONFLICT' && reason === 'dirty') setDirtyFolder(true);
      else setError(g.message);
      setBusy(false);
      return;
    } finally {
      running.current = null;
    }
    if (!alsoRemote || !remoteCopy) return done(folder ? `Deleted ${branch.name} and its folder` : `Deleted ${branch.name}`);
    if (await deleteRemote()) return done(`Deleted ${branch.name} here and on ${remote}`);
    // The opener's list drops the local branch now; the dialog stays for the remote one.
    onDeleted?.(branch.name);
    setLocalGone(true);
    setBusy(false);
  };

  const title = isRemote
    ? `Delete “${shortName}” on ${remote}?`
    : localGone
      ? `${branch.name} is still on ${remote}`
      : folder && dirtyFolder
        ? 'Its folder has changes that are not committed'
        : unmerged
          ? 'Its commits are not merged anywhere'
          : `Delete branch “${branch.name}”?`;
  const action = busy
    ? 'Deleting…'
    : localGone
      ? 'Try again'
      : isRemote
        ? `Delete on ${remote}`
        : folder && dirtyFolder
          ? 'Remove anyway'
          : unmerged
            ? 'Delete anyway'
            : folder
              ? 'Remove folder and delete'
              : 'Delete branch';

  return (
    <Modal isOpen onOpenChange={(o) => (o ? undefined : onClose())} width={460} top={160} role="alertdialog" aria-label={`Delete branch ${branch.name}`}>
      <div data-testid="dialog-delete-branch" className="ge-branch-dialog">
        <DialogHeader title={title} />
        <DialogBody>
          {isRemote ? (
            <p className="ge-branch-dialog__lead">
              The branch is removed from {remote} for everyone who works on this repository. Its commits are lost unless another branch has them.
            </p>
          ) : localGone ? (
            <p className="ge-branch-dialog__lead">
              <span className="ge-mono">{branch.name}</span> is deleted on this computer, but <span className="ge-mono">{remoteCopy?.name}</span> could not be
              deleted.
            </p>
          ) : folder && dirtyFolder ? (
            <p className="ge-branch-dialog__lead">
              <span className="ge-mono">{folder.displayPath}</span> has files that are not committed. Removing it anyway loses them.
            </p>
          ) : unmerged ? (
            <p className="ge-branch-dialog__lead">
              <span className="ge-mono">{branch.name}</span> has commits that no other branch has. Deleting it anyway loses them
              {alsoRemote ? '.' : ', unless they are on the remote.'}
            </p>
          ) : (
            <p className="ge-branch-dialog__lead">
              The branch is removed from this computer. Pages on other branches stay as they are.
              {folder ? (
                <>
                  {' '}
                  It is open in <span className="ge-mono">{folder.displayPath}</span>, so that folder is removed first.
                </>
              ) : null}
              {ahead > 0 ? (
                <>
                  {' '}
                  <span className="ge-branch-dialog__warning-text">
                    It has {plural(ahead, 'commit')} that {ahead === 1 ? 'is' : 'are'} not on the remote yet.
                  </span>
                </>
              ) : null}
            </p>
          )}
          {remoteCopy && !remoteOnly ? (
            <div className="ge-branch-dialog__also">
              <Checkbox isSelected={alsoRemote} onChange={setAlsoRemote} isDisabled={busy}>
                Also delete it on {remote}
              </Checkbox>
              <span className="ge-branch-dialog__hint">
                Removes <span className="ge-mono">{remoteCopy.name}</span> for everyone who works on this repository.
              </span>
            </div>
          ) : null}
          {error ? (
            <p role="alert" className="ge-branch-dialog__error">
              {error}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button
            size={36}
            onPress={() => {
              running.current?.abort();
              onClose();
            }}
            autoFocus
          >
            Cancel
          </Button>
          <Button size={36} variant="danger" isDisabled={busy} onPress={() => void remove()}>
            {action}
          </Button>
        </DialogFooter>
      </div>
    </Modal>
  );
}
