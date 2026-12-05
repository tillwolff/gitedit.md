import { useState, type FormEvent } from 'react';
import { isAbortError } from '@gitedit/platform';
import { Button, Checkbox, DialogBody, DialogFooter, DialogHeader, Modal, Select, TextField } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import { createBranch } from './flow';
import { LocalChangesChoice } from './LocalChangesChoice';
import { hasWork, normalizePrefix } from './names';
import { PutBackButton } from './PutBackButton';
import { useBranchNameCheck } from './useBranchName';

/**
 * "New branch…" (Branch menu; FR-GIT-04 create, FR-GIT-05 prefix). Not on a board; built from the dialog style of
 * BranchPicker/MergeStart: 500 wide, header 56, body, footer 64.
 *
 * - Name field prefilled with the configured prefix (`git.branchPrefix`, e.g. `docs/`), caret after it; checked
 *   while typing (empty, prefix only, already exists, git's ref rules via `git.branchNameProblem`).
 * - "Start from" a local branch (default: the current one).
 * - "Switch to the new branch" (default on) with the carry / stash choice when there is work in progress.
 * - Enter or "Create branch" creates; `BRANCH_EXISTS` / `INVALID_REF` show at the field, other errors above the footer.
 */
export function NewBranchDialog({ initialName, start, onClose }: { readonly initialName?: string; readonly start?: string; readonly onClose: () => void }) {
  const services = useServices();
  const config = useObservable(services.workspace.config);
  const git = useObservable(services.git.state);
  const prefix = normalizePrefix(config?.git.branchPrefix);
  const branches = useQuery(() => services.git.branches(), []);
  const wip = useQuery(() => services.git.workInProgress(), []);
  const [name, setName] = useState(initialName ?? prefix);
  const [touched, setTouched] = useState(initialName !== undefined);
  const current = git?.branch ?? null;
  const [from, setFrom] = useState<string | null>(start ?? null);
  const [checkout, setCheckout] = useState(true);
  const [carry, setCarry] = useState<'carry' | 'stash'>('carry');
  const [busy, setBusy] = useState(false);
  // `cause`: the error itself, for Put my changes back when its changes are kept in a stash entry.
  const [error, setError] = useState<{ readonly field: boolean; readonly message: string; readonly cause?: unknown } | null>(null);

  const local = branches.status === 'ready' ? branches.value.local : [];
  const existing = local.map((b) => b.name);
  const check = useBranchNameCheck(services, name, { prefix, existing });
  const startPoint = from ?? current ?? (branches.status === 'ready' ? branches.value.current : null);
  const options = local.map((b) => ({ id: b.name, label: b.name }));
  if (startPoint && !options.some((o) => o.id === startPoint)) options.unshift({ id: startPoint, label: startPoint });
  const work = wip.status === 'ready' ? wip.value : null;
  const fieldError = error?.field ? error.message : touched ? check.problem : null;
  const canCreate = !busy && !check.problem && !check.checking && name.trim() !== '';

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setTouched(true);
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    try {
      await createBranch(
        services,
        { name: name.trim(), checkout, ...(startPoint && startPoint !== current ? { start: startPoint } : {}), ...(checkout ? { localChanges: carry } : {}) },
        { wip: work },
      );
      onClose();
    } catch (err) {
      if (isAbortError(err)) return setBusy(false);
      const g = describeError(err);
      setError({ field: g.code === 'BRANCH_EXISTS' || g.code === 'INVALID_REF', message: g.message, cause: err });
      if (g.code === 'DIRTY_WORKTREE') setCarry('stash');
      setBusy(false);
    }
  };

  return (
    <Modal isOpen onOpenChange={(open) => (open ? undefined : onClose())} width={500} top={140} aria-label="New branch">
      <form onSubmit={(e) => void submit(e)} data-testid="dialog-new-branch" className="ge-branch-dialog">
        <DialogHeader title="New branch" />
        <DialogBody>
          <div className="ge-branch-dialog__fields">
            <TextField
              label="Branch name"
              mono
              autoFocus
              value={name}
              onChange={(v) => {
                setName(v);
                setTouched(true);
                if (error?.field) setError(null);
              }}
              isInvalid={!!fieldError}
              errorMessage={fieldError}
              {...(prefix ? { description: `Branches in this repository start with ${prefix}` } : {})}
              spellCheck="false"
              autoComplete="off"
            />
            {startPoint ? (
              <div className="ge-branch-dialog__row">
                <span className="ge-branch-dialog__label" id="new-branch-start">
                  Start from
                </span>
                <Select
                  aria-labelledby="new-branch-start"
                  aria-label="Start from"
                  variant="field"
                  options={options}
                  selectedKey={startPoint}
                  onSelectionChange={(k) => k !== null && setFrom(String(k))}
                />
              </div>
            ) : null}
            <Checkbox isSelected={checkout} onChange={setCheckout}>
              Switch to the new branch
            </Checkbox>
          </div>
          {checkout && hasWork(work) ? <LocalChangesChoice wip={work} value={carry} onChange={setCarry} variant="plain" /> : null}
          {error && !error.field ? (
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
            Cancel
          </Button>
          <Button size={36} variant="primary" type="submit" isDisabled={!canCreate}>
            {busy ? 'Creating…' : 'Create branch'}
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}
