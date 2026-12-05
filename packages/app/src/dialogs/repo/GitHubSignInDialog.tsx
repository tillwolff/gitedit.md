import { useEffect, useRef, useState, type FormEvent } from 'react';
import { isAbortError, isGitEditError, type Task } from '@gitedit/platform';
import { Button, DialogBody, DialogFooter, DialogHeader, InfoNote, Modal, Spinner, TextField } from '@gitedit/ui';
import { useObservable, useServices } from '../../services/context';
import type { GitHubAccountState } from '../../services/types';
import { RepoNotice, noticeFromError, type RepoNoticeState } from './RepoNotice';
import './repo-dialogs.css';

/**
 * "Sign in to GitHub" (FR-REPO-03; not designed, built from the dialog styles). Adapts to what the shell supports:
 * - signed in: shows the login and offers Sign out;
 * - otherwise it starts `accounts.signIn()` (OAuth device flow). While the account is `signing-in` with a user code
 *   it shows the code and opens the verification page in the browser. When the flow is not available
 *   (`UNSUPPORTED`, the desktop MVP) it falls back to a personal access token (`signInWithToken`).
 * The token is held only in this dialog's state until it is submitted, then cleared.
 */
export function GitHubSignInDialog({ onClose }: { readonly onClose: () => void }) {
  const services = useServices();
  const account = useObservable(services.accounts.github);
  const [mode, setMode] = useState<'flow' | 'token'>('flow');
  const [task, setTask] = useState<Task<GitHubAccountState> | null>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<RepoNoticeState | null>(null);
  const signedIn = account.status === 'signed-in';
  const tokenForm = useRef<HTMLFormElement>(null);

  // The token field owns the focus once it shows (the dialog would otherwise keep it on itself).
  useEffect(() => {
    if (mode === 'token') tokenForm.current?.querySelector<HTMLInputElement>('input[name="token"]')?.focus();
  }, [mode]);

  useEffect(() => {
    if (signedIn || mode !== 'flow') return;
    const t = services.accounts.signIn();
    setTask(t);
    t.result.then(
      () => onClose(),
      (err: unknown) => {
        if (t.signal.aborted || isAbortError(err)) return;
        setTask(null);
        setMode('token');
        if (!isGitEditError(err, 'UNSUPPORTED', 'NOT_IMPLEMENTED')) setNotice(noticeFromError(err, {}));
      },
    );
    return () => {
      t.cancel('Sign-in dialog closed');
    };
    // Starts once per dialog (and again only when switching back to the browser flow).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const submitToken = async (e: FormEvent) => {
    e.preventDefault();
    const value = token.trim();
    if (!value || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      await services.accounts.signInWithToken(value);
      setToken('');
      onClose();
    } catch (err) {
      setToken('');
      setNotice(noticeFromError(err, {}));
      setBusy(false);
    }
  };

  const signOut = async () => {
    setBusy(true);
    try {
      await services.accounts.signOut();
      onClose();
    } catch (err) {
      setNotice(noticeFromError(err, {}));
      setBusy(false);
    }
  };

  const close = () => {
    task?.cancel('Sign-in dialog closed');
    onClose();
  };

  return (
    <Modal isOpen width={480} top={140} onOpenChange={(open) => !open && close()}>
      <DialogHeader title={signedIn ? 'GitHub account' : 'Sign in to GitHub'} />
      {signedIn ? (
        <>
          <DialogBody>
            <p className="ge-repo-dialog__message">
              Signed in as <strong className="ge-repo-dialog__login">{account.login}</strong>. GitEdit.md uses this account to push and to open pull requests.
            </p>
            {notice ? <RepoNotice notice={notice} /> : null}
          </DialogBody>
          <DialogFooter>
            <Button size={36} isDisabled={busy} onPress={() => void signOut()}>
              Sign out
            </Button>
            <Button size={36} variant="primary" autoFocus onPress={close}>
              Done
            </Button>
          </DialogFooter>
        </>
      ) : mode === 'flow' ? (
        <>
          <DialogBody>
            {account.status === 'signing-in' && account.userCode ? (
              <>
                <p className="ge-repo-dialog__message">Enter this code on GitHub to connect GitEdit.md:</p>
                <p className="ge-repo-dialog__code" aria-label={`Code ${account.userCode}`}>
                  {account.userCode}
                </p>
                {account.verificationUri ? (
                  <Button size={36} variant="primary" onPress={() => void services.system.openExternal(account.verificationUri!)}>
                    Open GitHub
                  </Button>
                ) : null}
              </>
            ) : (
              <div className="ge-repo-dialog__message ge-repo-dialog__waiting">
                <Spinner label="Starting sign-in" /> Starting sign-in…
              </div>
            )}
            {notice ? <RepoNotice notice={notice} /> : null}
          </DialogBody>
          <DialogFooter>
            <Button
              variant="ghost"
              size={36}
              hint="Press to sign in with a personal access token instead"
              onPress={() => {
                task?.cancel('Switched to a token');
                setTask(null);
                setMode('token');
              }}
            >
              Use a token
            </Button>
            <Button size={36} onPress={close}>
              Cancel
            </Button>
          </DialogFooter>
        </>
      ) : (
        <form ref={tokenForm} onSubmit={(e) => void submitToken(e)} className="ge-repo-dialog__form">
          <DialogBody>
            <InfoNote>Browser sign-in is not available here. Sign in with a personal access token; git uses it for push and pull requests.</InfoNote>
            <TextField
              label="Personal access token"
              type="password"
              mono
              autoFocus
              name="token"
              value={token}
              onChange={setToken}
              isDisabled={busy}
              autoComplete="off"
              spellCheck="false"
              description="A fine-grained token with read and write access to the repository contents."
            />
            {notice ? <RepoNotice notice={notice} /> : null}
          </DialogBody>
          <DialogFooter>
            <Button size={36} onPress={close}>
              Cancel
            </Button>
            <Button size={36} variant="primary" type="submit" isDisabled={busy || token.trim() === ''}>
              {busy ? 'Signing in…' : 'Sign in'}
            </Button>
          </DialogFooter>
        </form>
      )}
    </Modal>
  );
}
