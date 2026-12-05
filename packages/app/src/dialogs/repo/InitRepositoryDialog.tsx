import { useState } from 'react';
import { isAbortError } from '@gitedit/platform';
import { Button, DialogBody, DialogFooter, DialogHeader, InfoNote, Modal } from '@gitedit/ui';
import { useServices } from '../../services/context';
import type { OpenResult } from '../../services/types';
import { RepoNotice, noticeFromError, type RepoNoticeState } from './RepoNotice';
import './repo-dialogs.css';

export interface InitRepositoryDialogProps {
  /** Absolute host path of the folder that is not a repository. */
  readonly absPath: string;
  /** Home-abbreviated path for display (`~/Downloads/notes`). */
  readonly displayPath: string;
  readonly onClose: () => void;
  /** `git init` succeeded; the result of opening the new repository (usually `needs-docs-root` → Setup). */
  readonly onInitialized: (result: OpenResult) => void;
}

/**
 * "Not a git repository — initialize?" (FR-REPO-01; not designed, built from the dialog styles). Shown when a picked
 * or dropped folder has no repository. Initialize runs `repositories.init` (`git init`, then open); nothing else is
 * written. Cancel and Escape leave the folder untouched.
 */
export function InitRepositoryDialog({ absPath, displayPath, onClose, onInitialized }: InitRepositoryDialogProps) {
  const services = useServices();
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState<RepoNoticeState | null>(null);

  const init = async () => {
    setRunning(true);
    setNotice(null);
    try {
      const result = await services.repositories.init(absPath);
      onInitialized(result);
    } catch (err) {
      // Declining the folder confirmation (desktop) cancels quietly.
      if (!isAbortError(err)) setNotice(noticeFromError(err, { retry: () => void init(), copyDetails: (t) => void services.system.copyText(t) }));
      setRunning(false);
    }
  };

  return (
    <Modal
      isOpen
      role="alertdialog"
      width={460}
      top={160}
      isDismissable={!running}
      isKeyboardDismissDisabled={running}
      onOpenChange={(open) => {
        if (!open && !running) onClose();
      }}
    >
      <DialogHeader title="Not a git repository" closeHint="Press to close without changing the folder" />
      <DialogBody>
        <p className="ge-repo-dialog__message">
          <span className="ge-repo-dialog__path">{displayPath}</span> is not a git repository yet. Initialize one to edit its pages in GitEdit.md.
        </p>
        <InfoNote>Runs git init, which adds a .git folder. Your files are not changed or committed.</InfoNote>
        {notice ? <RepoNotice notice={notice} /> : null}
      </DialogBody>
      <DialogFooter>
        <Button size={36} isDisabled={running} onPress={onClose}>
          Cancel
        </Button>
        <Button size={36} variant="primary" autoFocus isDisabled={running} onPress={() => void init()}>
          {running ? 'Initializing…' : 'Initialize repository'}
        </Button>
      </DialogFooter>
    </Modal>
  );
}
