import { useEffect, useRef, useState, type FormEvent } from 'react';
import { isAbortError, type Task } from '@gitedit/platform';
import { Button, DialogBody, DialogFooter, DialogHeader, Modal, ProgressBar, TextField } from '@gitedit/ui';
import { useObservable, useServices } from '../../services/context';
import type { CloneUrlCheck, OpenResult } from '../../services/types';
import { joinHostPath, repoNameFromUrl } from './helpers';
import { RepoNotice, noticeFromError, type RepoNoticeState } from './RepoNotice';
import './repo-dialogs.css';

export interface CloneDialogProps {
  readonly onClose: () => void;
  /** The clone finished and was opened (usually `needs-docs-root` → Setup "Step 2 of 2"). */
  readonly onCloned: (result: OpenResult) => void;
  /** Guided action for `AUTH_REQUIRED` / `AUTH_FAILED` ("Sign in"). */
  readonly onSignIn?: () => void;
  /** Prefilled URL, checked when the dialog opens. */
  readonly initialUrl?: string;
}

const CHECK_DELAY_MS = 200;

/**
 * Clone a repository (FR-REPO-02; not designed, built from the dialog styles): HTTPS or SSH URL with a live check
 * (`repositories.checkCloneUrl`), a destination that follows the URL until edited (`suggestCloneDestination`, or
 * "Choose…" → `pickCloneDestination` picks the parent folder), then a cancellable {@link Task} with progress. While
 * the clone runs the dialog cannot be dismissed by accident: Escape and the scrim are disabled and "Cancel clone"
 * cancels the task (`CANCELLED` returns to the form).
 */
export function CloneDialog({ onClose, onCloned, onSignIn, initialUrl = '' }: CloneDialogProps) {
  const services = useServices();
  const canPick = services.app.info.capabilities.nativeFolderDialog;
  const [url, setUrl] = useState(initialUrl);
  const [destination, setDestination] = useState('');
  const [destinationEdited, setDestinationEdited] = useState(false);
  const [check, setCheck] = useState<{ readonly url: string; readonly result: CloneUrlCheck } | null>(null);
  const [task, setTask] = useState<Task<OpenResult> | null>(null);
  const [notice, setNotice] = useState<RepoNoticeState | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const seq = useRef(0);
  const destinationEditedRef = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);

  const runCheck = (value: string) => {
    const u = value.trim();
    const mine = ++seq.current;
    clearTimeout(timer.current);
    if (!u) {
      setCheck(null);
      if (!destinationEditedRef.current) setDestination('');
      return;
    }
    timer.current = setTimeout(() => {
      services.repositories.checkCloneUrl(u).then(
        (result) => {
          if (seq.current === mine) setCheck({ url: u, result });
        },
        () => undefined,
      );
      if (!destinationEditedRef.current)
        services.repositories.suggestCloneDestination(u).then(
          (d) => {
            if (seq.current === mine && !destinationEditedRef.current) setDestination(d);
          },
          () => undefined,
        );
    }, CHECK_DELAY_MS);
  };

  useEffect(() => {
    // The URL field owns the initial focus (the dialog would otherwise focus itself on mount).
    formRef.current?.querySelector<HTMLInputElement>('input[name="url"]')?.focus();
    if (initialUrl) runCheck(initialUrl);
    return () => clearTimeout(timer.current);
    // Runs once for the prefilled URL; later checks are driven by typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const running = task !== null;
  const trimmed = url.trim();
  const currentCheck = check && check.url === trimmed ? check.result : null;
  const urlInvalid = currentCheck !== null && !currentCheck.ok;
  const canClone = !running && trimmed !== '' && destination.trim() !== '' && !urlInvalid;

  const onUrlChange = (value: string) => {
    setUrl(value);
    setNotice(null);
    runCheck(value);
  };

  const chooseDestination = async () => {
    try {
      const parent = await services.repositories.pickCloneDestination();
      if (!parent) return;
      destinationEditedRef.current = true;
      setDestinationEdited(true);
      setDestination(joinHostPath(parent, repoNameFromUrl(trimmed) ?? 'repository'));
    } catch (err) {
      setNotice(noticeFromError(err, {}));
    }
  };

  const start = async () => {
    if (!canClone) return;
    setNotice(null);
    let result: CloneUrlCheck;
    try {
      result = currentCheck ?? (await services.repositories.checkCloneUrl(trimmed));
    } catch (err) {
      setNotice(noticeFromError(err, { retry: () => void start() }));
      return;
    }
    setCheck({ url: trimmed, result });
    if (!result.ok) return;
    const t = services.repositories.clone({ url: trimmed, destination: destination.trim() });
    setTask(t);
    try {
      onCloned(await t.result);
    } catch (err) {
      setTask(null);
      if (isAbortError(err)) setNotice({ tone: 'info', message: 'Clone cancelled. Nothing was opened.' });
      else
        setNotice(
          noticeFromError(err, {
            retry: () => void start(),
            ...(onSignIn ? { signIn: onSignIn } : {}),
            copyDetails: (text) => void services.system.copyText(text),
          }),
        );
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void start();
  };

  const urlDescription = currentCheck?.ok
    ? `${currentCheck.transport === 'ssh' ? 'SSH' : 'HTTPS'}${currentCheck.displayName ? ` · ${currentCheck.displayName}` : ''}`
    : 'HTTPS or SSH, e.g. https://github.com/acme/platform.git';

  return (
    <Modal
      isOpen
      width={560}
      top={120}
      isDismissable={!running}
      isKeyboardDismissDisabled={running}
      onOpenChange={(open) => {
        if (!open && !running) onClose();
      }}
    >
      <DialogHeader title="Clone repository" hideClose={running} />
      <form ref={formRef} className="ge-repo-dialog__form" onSubmit={submit} aria-busy={running}>
        <DialogBody>
          <TextField
            label="Repository URL"
            mono
            autoFocus
            name="url"
            value={url}
            onChange={onUrlChange}
            isDisabled={running}
            isInvalid={urlInvalid}
            placeholder="https://github.com/acme/platform.git"
            description={urlInvalid ? undefined : urlDescription}
            errorMessage={currentCheck?.message ?? 'Use an HTTPS or SSH URL.'}
            autoComplete="off"
            spellCheck="false"
          />
          <div className="ge-repo-dialog__dest">
            <TextField
              label="Clone into"
              mono
              name="destination"
              value={destination}
              onChange={(v) => {
                destinationEditedRef.current = v.trim() !== '';
                setDestinationEdited(v.trim() !== '');
                setDestination(v);
              }}
              isDisabled={running}
              description={destinationEdited ? 'A new or empty folder.' : 'A new or empty folder. Follows the URL until you change it.'}
              autoComplete="off"
              spellCheck="false"
              className="ge-repo-dialog__dest-field"
            />
            {canPick ? (
              <Button size={36} isDisabled={running} onPress={() => void chooseDestination()} className="ge-repo-dialog__dest-button">
                Choose…
              </Button>
            ) : null}
          </div>
          {task ? <CloneProgress task={task} /> : null}
          {notice ? <RepoNotice notice={notice} /> : null}
        </DialogBody>
        <DialogFooter>
          {running ? (
            <Button size={36} isDisabled={!task.cancellable} onPress={() => task.cancel('Cancelled by the user')}>
              Cancel clone
            </Button>
          ) : (
            <Button size={36} onPress={onClose}>
              Cancel
            </Button>
          )}
          <Button size={36} variant="primary" type="submit" isDisabled={!canClone}>
            {running ? 'Cloning…' : 'Clone'}
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}

/** Progress of the running clone: phase line, counts and a bar (indeterminate until git reports a fraction). */
function CloneProgress({ task }: { readonly task: Task<OpenResult> }) {
  const progress = useObservable(task.progress);
  const phase = progress.message ?? progress.phase ?? 'Starting';
  const counts = progress.total ? ` ${progress.completed ?? 0} of ${progress.total}` : '';
  const percent = progress.fraction !== undefined ? Math.round(progress.fraction * 100) : null;
  return (
    <div className="ge-repo-dialog__progress" aria-live="polite">
      <div className="ge-repo-dialog__progress-line">
        <span>{task.title}</span>
        <span className="ge-repo-dialog__progress-phase">
          {phase}
          {counts}
          {percent !== null ? ` · ${percent}%` : ''}
        </span>
      </div>
      <ProgressBar label={task.title} value={percent ?? 0} isIndeterminate={percent === null} valueLabel={phase} />
    </div>
  );
}
