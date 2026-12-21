import { useState } from 'react';
import { isAbortError } from '@gitedit/platform';
import { Button, DialogBody, DialogFooter, DialogHeader, Modal, Spinner } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import { describeError, keptStashOf } from '../../services/errors';
import { switchBranch } from './flow';
import { LocalChangesChoice } from './LocalChangesChoice';
import { withoutRemote } from './names';
import { PutBackButton } from './PutBackButton';

/**
 * Switch prompt (FR-GIT-04: uncommitted edits are stashed or carried over with a clear prompt; since D-36 every edit is
 * on disk, so there is nothing unsaved to ask about) for switches that do not start in the Branch picker (which has
 * the same choice inline): the legend and the two radios of the Branch picker, then `Open {branch}`.
 *
 * `carryFailed` (git refused to carry them, `DIRTY_WORKTREE`): explains why and leaves only stashing. The same state is
 * reached when the carry attempt from this dialog fails.
 */
export function SwitchBranchDialog({ name, carryFailed, onClose }: { readonly name: string; readonly carryFailed?: boolean; readonly onClose: () => void }) {
  const services = useServices();
  const git = useObservable(services.git.state);
  const wip = useQuery(() => services.git.workInProgress(), []);
  const [blocked, setBlocked] = useState(carryFailed ?? false);
  const [choice, setChoice] = useState<'carry' | 'stash'>(carryFailed ? 'stash' : 'carry');
  const [busy, setBusy] = useState(false);
  // `cause`: the error itself, for Put my changes back when its changes are kept in a stash entry.
  const [error, setError] = useState<{ readonly message: string; readonly cause: unknown } | null>(null);
  const target = withoutRemote(name);
  const current = git?.branch ?? 'this branch';

  const open = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await switchBranch(services, name, { localChanges: choice, wip: wip.status === 'ready' ? wip.value : null });
      onClose();
    } catch (err) {
      if (isAbortError(err)) return setBusy(false);
      const g = describeError(err);
      if (g.code === 'DIRTY_WORKTREE' && !keptStashOf(err)) {
        setBlocked(true);
        setChoice('stash');
      } else setError({ message: g.message, cause: err });
      setBusy(false);
    }
  };

  return (
    <Modal isOpen onOpenChange={(o) => (o ? undefined : onClose())} width={500} top={140} aria-label={`Open ${target}`}>
      <div data-testid="dialog-switch-branch" className="ge-branch-dialog">
        <DialogHeader title={`Open ${target}?`}>
          <span className="ge-branch-dialog__now">
            Now on <span className="ge-mono">{current}</span>
          </span>
        </DialogHeader>
        <DialogBody>
          {blocked ? (
            <p role="alert" className="ge-branch-dialog__warning">
              Your changes cannot come along: {target} changed the same files. Stash them here to open {target} clean; they come back when you open {current}{' '}
              again.
            </p>
          ) : null}
          {wip.status === 'ready' ? (
            <LocalChangesChoice wip={wip.value} value={choice} onChange={setChoice} carryDisabled={blocked} variant="plain" />
          ) : (
            <Spinner label="Checking your changes" />
          )}
          {error ? (
            <div className="ge-branch-dialog__failure">
              <p role="alert" className="ge-branch-dialog__error">
                {error.message}
              </p>
              <PutBackButton error={error.cause} onBack={() => setError(null)} />
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button size={36} onPress={onClose}>
            {blocked ? `Stay on ${current}` : 'Cancel'}
          </Button>
          <Button size={36} variant="primary" isDisabled={busy || wip.status === 'loading'} onPress={() => void open()} autoFocus>
            {busy ? 'Opening…' : choice === 'stash' && blocked ? `Stash and open ${target}` : `Open ${target}`}
          </Button>
        </DialogFooter>
      </div>
    </Modal>
  );
}
