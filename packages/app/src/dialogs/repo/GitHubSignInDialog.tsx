import { useEffect, useRef, useState, type FormEvent } from 'react';
import { isAbortError, isGitEditError, type Task } from '@gitedit/platform';
import { Button, DialogBody, DialogFooter, DialogHeader, InfoNote, Modal, Spinner, TextField } from '@gitedit/ui';
import { useObservable, useServices } from '../../services/context';
import type { GitHubAccountState } from '../../services/types';
import { RepoNotice, noticeFromError, type RepoNoticeState } from './RepoNotice';
import './repo-dialogs.css';

/**
 * "Sign in to GitHub" (FR-REPO-03, F3; not designed, built from the dialog styles). Adapts to what the shell supports:
 * - signed in: shows the login and offers Sign out; after a browser sign-in through the GitEdit.md GitHub App also
 *   "Choose repositories", the GitHub page where the user gives the app access to repositories (its sign-in works
 *   only there);
 * - otherwise it starts `accounts.signIn()` (desktop: GitHub's device flow). While the account is `signing-in` with a
 *   user code it shows the code; "Copy code and open GitHub" puts it on the clipboard and opens the verification page
 *   in the browser, and the dialog closes once the user entered it there. A declined or expired code, or no
 *   connection, shows the reason with "Retry" (a new code). When the shell has no browser sign-in
 *   (`UNSUPPORTED`, `NOT_IMPLEMENTED`) or GitHub does not accept the build's app (`CONFIG_INVALID`), it asks for a
 *   personal access token instead (`signInWithToken`); "Use a token" switches to that by choice.
 * The token is held only in this dialog's state until it is submitted, then cleared.
 */
export function GitHubSignInDialog({ onClose }: { readonly onClose: () => void }) {
  const services = useServices();
  const account = useObservable(services.accounts.github);
  const [mode, setMode] = useState<'flow' | 'token'>('flow');
  /** Set when the shell has no browser sign-in: the token form says so and offers no way back. */
  const [browserUnavailable, setBrowserUnavailable] = useState(false);
  /** Bumped by "Retry": a new browser sign-in (a new code). */
  const [attempt, setAttempt] = useState(0);
  const [task, setTask] = useState<Task<GitHubAccountState> | null>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<RepoNoticeState | null>(null);
  const [copied, setCopied] = useState(false);
  const signedIn = account.status === 'signed-in';
  const tokenForm = useRef<HTMLFormElement>(null);
  /** The user pressed Sign out here: the dialog closes instead of starting a new sign-in. */
  const signingOut = useRef(false);

  // The token field owns the focus once it shows (the dialog would otherwise keep it on itself).
  useEffect(() => {
    if (mode === 'token') tokenForm.current?.querySelector<HTMLInputElement>('input[name="token"]')?.focus();
  }, [mode]);

  useEffect(() => {
    if (signedIn || mode !== 'flow' || signingOut.current) return;
    const t = services.accounts.signIn();
    /** Set when this dialog ends the sign-in itself (closed, switched to a token, a new attempt). */
    let ended = false;
    setTask(t);
    setNotice(null);
    setCopied(false);
    t.result.then(
      () => onClose(),
      (err: unknown) => {
        if (ended) return;
        setTask(null);
        if (t.signal.aborted || isAbortError(err) || isGitEditError(err, 'CANCELLED')) {
          // Ended elsewhere: a sign-in started in another window, or a sign-out there.
          setNotice({
            tone: 'info',
            message: 'This sign-in was stopped, for example by one started in another window.',
            actions: [{ label: 'Retry', run: () => setAttempt((n) => n + 1) }],
          });
          return;
        }
        if (isGitEditError(err, 'UNSUPPORTED', 'NOT_IMPLEMENTED', 'CONFIG_INVALID')) {
          setBrowserUnavailable(true);
          setMode('token');
          if (isGitEditError(err, 'CONFIG_INVALID')) setNotice(noticeFromError(err, {}));
          return;
        }
        // Declined on GitHub, the code expired, or no connection: say why, and offer a new code.
        setNotice(noticeFromError(err, { retry: () => setAttempt((n) => n + 1) }));
      },
    );
    return () => {
      ended = true;
      t.cancel('Sign-in dialog closed');
    };
    // Starts once per dialog, again when switching back to the browser, on "Retry", and when the account was signed
    // out while the dialog showed it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, attempt, signedIn]);

  const openGitHub = async (code: string, page: string) => {
    try {
      await services.system.copyText(code);
      setCopied(true);
    } catch {
      // No clipboard: the code is on screen to type.
    }
    try {
      await services.system.openExternal(page);
    } catch (err) {
      setNotice(noticeFromError(err, {}));
    }
  };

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
    signingOut.current = true;
    setBusy(true);
    try {
      await services.accounts.signOut();
      onClose();
    } catch (err) {
      signingOut.current = false;
      setNotice(noticeFromError(err, {}));
      setBusy(false);
    }
  };

  const openAccess = async (url: string) => {
    try {
      await services.system.openExternal(url);
    } catch (err) {
      setNotice(noticeFromError(err, {}));
    }
  };

  // Closing unmounts the dialog, whose effect cleanup cancels a running sign-in.
  const close = () => onClose();

  return (
    <Modal isOpen width={480} top={140} onOpenChange={(open) => !open && close()}>
      <DialogHeader title={signedIn ? 'GitHub account' : 'Sign in to GitHub'} />
      {signedIn ? (
        <>
          <DialogBody>
            <p className="ge-repo-dialog__message">
              Signed in as <strong className="ge-repo-dialog__login">{account.login}</strong>. GitEdit.md uses this account to push and to open pull requests.
            </p>
            {account.accessUrl ? (
              <>
                <p className="ge-repo-dialog__message">
                  GitEdit.md can push only to repositories you give it access to on GitHub. If a push is refused, add the repository there. An organization's
                  repositories need an owner of the organization to give access; anyone else can send them a request from that page.
                </p>
                <Button size={36} hint="Press to choose on GitHub which repositories GitEdit.md may use" onPress={() => void openAccess(account.accessUrl!)}>
                  Choose repositories
                </Button>
              </>
            ) : null}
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
            {account.status === 'signing-in' && account.userCode && task ? (
              <>
                <p className="ge-repo-dialog__message">Enter this code on GitHub to connect GitEdit.md:</p>
                <p className="ge-repo-dialog__code" aria-label={`Code ${account.userCode}`}>
                  {account.userCode}
                </p>
                {account.verificationUri ? (
                  <Button size={36} variant="primary" autoFocus onPress={() => void openGitHub(account.userCode!, account.verificationUri!)}>
                    {copied ? 'Open GitHub again' : 'Copy code and open GitHub'}
                  </Button>
                ) : null}
                <div className="ge-repo-dialog__message ge-repo-dialog__waiting" role="status">
                  <Spinner label="Waiting for GitHub" />
                  {copied ? 'Code copied. Paste it on GitHub and confirm; this window continues by itself.' : 'Waiting for you to confirm the code on GitHub…'}
                </div>
              </>
            ) : task ? (
              <div className="ge-repo-dialog__message ge-repo-dialog__waiting">
                <Spinner label="Starting sign-in" /> Starting sign-in…
              </div>
            ) : null}
            {notice ? <RepoNotice notice={notice} /> : null}
          </DialogBody>
          <DialogFooter>
            <Button
              variant="ghost"
              size={36}
              hint="Press to sign in with a personal access token instead"
              onPress={() => {
                // Leaving the browser mode cancels its sign-in (the effect's cleanup).
                setTask(null);
                setNotice(null);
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
            <InfoNote>
              {browserUnavailable
                ? 'Browser sign-in is not available here. Sign in with a personal access token; git uses it for push and pull requests.'
                : 'Sign in with a personal access token from your GitHub settings; git uses it for push and pull requests.'}
            </InfoNote>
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
            {browserUnavailable ? null : (
              <Button
                variant="ghost"
                size={36}
                hint="Press to sign in on GitHub in your browser instead"
                onPress={() => {
                  setToken('');
                  setNotice(null);
                  setMode('flow');
                }}
              >
                Use the browser
              </Button>
            )}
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
