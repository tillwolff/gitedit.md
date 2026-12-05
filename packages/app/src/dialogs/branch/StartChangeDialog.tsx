import { useState, type FormEvent } from 'react';
import { isAbortError } from '@gitedit/platform';
import { Button, DialogBody, DialogFooter, DialogHeader, Icon, Modal, TextField } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import type { TreeSnapshot } from '../../services/types';
import { createBranch, branchToasts } from './flow';
import { normalizePrefix, suggestBranchName } from './names';
import { useBranchNameCheck } from './useBranchName';

/**
 * "Start a change" (FR-GIT-05, guided flow for non-git users). Offered when someone edits a protected branch (e.g.
 * `main`): their edits move to a new branch named with the configured prefix (`git.branchPrefix`, `docs/`) plus the
 * page slug, and `main` stays untouched until a pull request merges the change. Not on a board; same dialog
 * language as BranchPicker / MergeStart, the lock and the "protected" wording of BranchPicker's protected marker.
 *
 * Copy: title `Start a change`; lead `main is protected.` + explanation; field `Name your change`; buttons
 * `Keep editing on main` (only when offered on entering Edit; otherwise `Cancel`) and `Start change`.
 * Always carries the work in progress (that is the point of the flow).
 */
export function StartChangeDialog({
  reason,
  pagePath,
  onClose,
}: {
  readonly reason: 'edit' | 'commit' | 'push' | 'menu';
  readonly pagePath?: string | null;
  readonly onClose: () => void;
}) {
  const services = useServices();
  const git = useObservable(services.git.state);
  const config = useObservable(services.workspace.config);
  const tree = useObservable(services.workspace.tree);
  const prefix = normalizePrefix(config?.git.branchPrefix);
  const branches = useQuery(() => services.git.branches(), []);
  const existing =
    branches.status === 'ready' ? [...branches.value.local.map((b) => b.name), ...branches.value.remote.map((b) => b.name.replace(/^[^/]+\//, ''))] : [];
  const title = pageTitle(tree, pagePath ?? null);
  const suggested = suggestBranchName(prefix, title, existing);
  const [name, setName] = useState<string | null>(null);
  const value = name ?? suggested;
  const check = useBranchNameCheck(services, value, { prefix, existing });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const branch = git?.branch ?? 'this branch';

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || check.problem || check.checking) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = await createBranch(services, { name: value.trim(), checkout: true, localChanges: 'carry' }, { toast: false });
      branchToasts.show({
        title: `You are on ${outcome?.branch ?? value.trim()}`,
        description: `Your edits came with you. Commit when you are ready; ${branch} stays as it is until a pull request merges the change.`,
        tone: 'success',
      });
      onClose();
    } catch (err) {
      if (isAbortError(err)) return setBusy(false);
      setError(describeError(err).message);
      setBusy(false);
    }
  };

  const lead =
    reason === 'push'
      ? `${branch} is protected, so the push was refused.`
      : reason === 'commit'
        ? `${branch} is protected, so commits go through a pull request.`
        : `${branch} is protected.`;

  return (
    <Modal isOpen onOpenChange={(open) => (open ? undefined : onClose())} width={500} top={140} aria-label="Start a change">
      <form onSubmit={(e) => void submit(e)} data-testid="dialog-start-change" className="ge-branch-dialog">
        <DialogHeader title="Start a change" />
        <DialogBody>
          <div className="ge-start-change__lead">
            <Icon name="lock" size={16} strokeWidth={2} />
            <p>
              <strong>{lead}</strong> Start your own branch for this change. Your edits come with you, and your team reviews the change in a pull request before
              it lands on {branch}.
            </p>
          </div>
          <TextField
            label="Name your change"
            mono
            autoFocus
            value={value}
            onChange={(v) => {
              setName(v);
              setError(null);
            }}
            isInvalid={!!check.problem || !!error}
            errorMessage={check.problem ?? error}
            {...(prefix ? { description: `Branch names start with ${prefix}` } : {})}
            spellCheck="false"
            autoComplete="off"
          />
        </DialogBody>
        <DialogFooter>
          <Button size={36} onPress={onClose}>
            {reason === 'edit' ? `Keep editing on ${branch}` : 'Cancel'}
          </Button>
          <Button size={36} variant="primary" type="submit" isDisabled={busy || !!check.problem || check.checking}>
            {busy ? 'Starting…' : 'Start change'}
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}

/** Title of the page being edited (tree title), for the name suggestion. */
function pageTitle(tree: TreeSnapshot | null, path: string | null): string | null {
  if (!tree || !path) return null;
  for (const node of tree.nodes.values()) if (node.pagePath === path) return node.title;
  return null;
}
