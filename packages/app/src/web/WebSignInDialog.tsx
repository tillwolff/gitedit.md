import { useEffect, useRef, useState, type FormEvent } from 'react';
import { isAbortError, isGitEditError, type Task } from '@gitedit/platform';
import { TOKEN_HOSTS, type TokenHostId } from '@gitedit/git/hosts';
import { Button, Callout, Checkbox, DialogBody, DialogFooter, DialogHeader, Icon, IconButton, Modal, Spinner, TextField, TextLink, cx } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import type { GitHostId, GitHubAccountState, HostAccountState } from '../services/types';
import type { SignInHost } from '../router';
import { RepoNotice, noticeFromError, type RepoNoticeState } from '../dialogs/repo/RepoNotice';
import { SOURCE_URL } from '../dialogs/repo/AboutDialog';
import '../dialogs/repo/repo-dialogs.css';
import './web.css';

/** Where a company's own relay is explained (the "Other server" step). */
export const RELAY_DOCS_URL = `${SOURCE_URL}/blob/develop/apps/relay/README.md`;

const HOST_LABELS: Readonly<Record<SignInHost, string>> = {
  github: 'GitHub',
  gitlab: 'GitLab.com',
  bitbucket: 'Bitbucket',
  azure: 'Azure DevOps',
  codeberg: 'Codeberg',
  other: 'Other server',
};
const HOST_ORDER: readonly SignInHost[] = ['github', 'gitlab', 'bitbucket', 'azure', 'codeberg', 'other'];

const tokenInfo = (id: TokenHostId) => TOKEN_HOSTS.find((h) => h.id === id)!;

export interface WebSignInDialogProps {
  readonly onClose: () => void;
  /** The host picked when it opens (default GitHub); the address keeps it (`#/welcome?dialog=sign-in&host=gitlab`). */
  readonly host?: SignInHost;
  /** Another host was picked (the address follows). */
  readonly onHostChange?: (host: SignInHost) => void;
  /** The sign-in succeeded (by code or token); without it the dialog just closes (`onClose`). */
  readonly onSignedIn?: () => void;
}

/**
 * Sign in to your git host (WebSignIn board, 540 wide; the web start page's "Sign in to GitHub", D-60). The hosts as
 * chips: GitHub signs in by code (the device flow through the relay, run by the repo worker) or with a personal access
 * token ("Use a token"); GitLab.com, Bitbucket, Azure DevOps and Codeberg with a token; "Other server" explains that
 * a self-hosted server needs a relay the company runs (Continue stays off).
 *
 * - The code step shows the code, "Copy code and open GitHub", the wait, the warning never to enter a code someone sent,
 *   and "Stay signed in on this browser" (off: the sign-in ends when the browser closes, or after 8 hours; on: the refresh
 *   token is kept, encrypted).
 *   The dialog closes once the code was entered on GitHub. A declined or expired code shows why, with Retry.
 * - The token step: the host's hint and "Create a token" link; the token is held in this dialog only until it is
 *   submitted, then cleared ("The token is encrypted and kept only in this browser").
 * - Signed in (not designed): the account and Sign out; for GitHub by code also "Choose repositories" and whether it
 *   stays signed in.
 */
export function WebSignInDialog({ onClose, host: initialHost = 'github', onHostChange, onSignedIn = onClose }: WebSignInDialogProps) {
  const services = useServices();
  const accounts = services.accounts;
  const github = useObservable(accounts.github);
  const hostsStore = accounts.hosts;
  const [host, setHost] = useState<SignInHost>(initialHost);
  /** GitHub only: by code (default) or with a token. */
  const [githubMode, setGithubMode] = useState<'code' | 'token'>('code');
  /** The code step is not available in this build: GitHub asks for a token and offers no way back. */
  const [codeUnavailable, setCodeUnavailable] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [task, setTask] = useState<Task<GitHubAccountState> | null>(null);
  const [notice, setNotice] = useState<RepoNoticeState | null>(null);
  const [copied, setCopied] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [server, setServer] = useState('');
  const signingOut = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);

  const isGithub = host === 'github';
  const githubSignedIn = github.status === 'signed-in';
  const step: 'code' | 'token' | 'other' | 'account' =
    host === 'other' ? 'other' : isGithub ? (githubSignedIn ? 'account' : githubMode === 'code' && !codeUnavailable ? 'code' : 'token') : 'token';

  const pick = (h: SignInHost) => {
    setHost(h);
    setGithubMode('code');
    setNotice(null);
    setToken('');
    onHostChange?.(h);
  };

  // The sign-in by code runs while the GitHub code step shows: again on Retry, and after a sign-out shown here.
  useEffect(() => {
    if (step !== 'code' || signingOut.current) return;
    const t = accounts.signIn();
    let ended = false;
    setTask(t);
    setNotice(null);
    setCopied(false);
    t.result.then(
      () => onSignedIn(),
      (err: unknown) => {
        if (ended) return;
        setTask(null);
        if (t.signal.aborted || isAbortError(err) || isGitEditError(err, 'CANCELLED')) {
          setNotice({
            tone: 'info',
            message: 'This sign-in was stopped, for example by one started in another tab.',
            actions: [{ label: 'Retry', run: () => setAttempt((n) => n + 1) }],
          });
          return;
        }
        if (isGitEditError(err, 'UNSUPPORTED', 'NOT_IMPLEMENTED', 'CONFIG_INVALID')) {
          setCodeUnavailable(true);
          if (isGitEditError(err, 'CONFIG_INVALID')) setNotice(noticeFromError(err, {}));
          return;
        }
        setNotice(noticeFromError(err, { retry: () => setAttempt((n) => n + 1) }));
      },
    );
    return () => {
      ended = true;
      t.cancel('Sign-in dialog closed');
    };
    // Starts once per code step, and again on Retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, attempt]);

  // The token field owns the focus once it shows.
  useEffect(() => {
    if (step === 'token') formRef.current?.querySelector<HTMLInputElement>('input[name="token"]')?.focus();
  }, [step, host]);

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
  const copyCode = async (code: string) => {
    try {
      await services.system.copyText(code);
      setCopied(true);
    } catch {
      // The code is on screen.
    }
  };
  const openLink = (url: string) => void services.system.openExternal(url).catch((err: unknown) => setNotice(noticeFromError(err, {})));

  const submitToken = async (e: FormEvent) => {
    e.preventDefault();
    const value = token.trim();
    if (!value || busy || host === 'other') return;
    setBusy(true);
    setNotice(null);
    try {
      if (host === 'github') await accounts.signInWithToken(value);
      else await accounts.signInToHost!(host, value);
      setToken('');
      onSignedIn();
    } catch (err) {
      setToken('');
      setNotice(noticeFromError(err, {}));
      setBusy(false);
    }
  };

  const signOut = async () => {
    signingOut.current = true;
    setBusy(true);
    setNotice(null);
    try {
      if (host === 'github') await accounts.signOut();
      else if (host !== 'other') await accounts.signOutOfHost!(host);
      onClose();
    } catch (err) {
      signingOut.current = false;
      setNotice(noticeFromError(err, {}));
      setBusy(false);
    }
  };

  const hostAccounts = useHostAccounts();
  const otherSignedIn =
    !isGithub && host !== 'other' && hostAccounts?.[host].status === 'signed-in' ? (hostAccounts[host] as HostAccountState & { status: 'signed-in' }) : null;
  const showAccount = step === 'account' || otherSignedIn !== null;

  const chips = (
    <div role="radiogroup" aria-label="Git host" className="ge-web-sign-in__hosts">
      {HOST_ORDER.filter((h) => h === 'github' || h === 'other' || hostsStore !== undefined).map((h) => (
        <button
          key={h}
          type="button"
          role="radio"
          aria-checked={h === host}
          className={cx('ge-web-sign-in__host', h === host && 'is-on')}
          title={`Press to sign in to ${h === 'other' ? 'another server' : HOST_LABELS[h]}`}
          disabled={busy}
          onClick={() => pick(h)}
        >
          {HOST_LABELS[h]}
        </button>
      ))}
    </div>
  );

  const close = () => onClose();

  return (
    <Modal isOpen width={540} top={120} onOpenChange={(open) => !open && close()}>
      <DialogHeader title="Sign in to your git host" />
      <form ref={formRef} className="ge-repo-dialog__form" onSubmit={(e) => void submitToken(e)}>
        <DialogBody>
          {chips}
          {showAccount ? (
            <SignedIn
              host={host as TokenHostId}
              github={github}
              login={isGithub ? (github.status === 'signed-in' ? github.login : '') : (otherSignedIn?.login ?? '')}
              now={services.app.info.now()}
              onChooseRepositories={(url) => openLink(url)}
            />
          ) : step === 'code' ? (
            <CodeStep
              github={github}
              running={task !== null}
              copied={copied}
              onCopy={(c) => void copyCode(c)}
              onOpenGitHub={(c, p) => void openGitHub(c, p)}
              canStay={accounts.setStaySignedIn !== undefined}
              onStay={(on) => void accounts.setStaySignedIn?.(on)}
            />
          ) : step === 'token' && host !== 'other' ? (
            <TokenStep
              host={host}
              token={token}
              busy={busy}
              unavailable={isGithub && codeUnavailable}
              onToken={(v) => {
                setToken(v);
                setNotice(null);
              }}
              onCreate={(url) => openLink(url)}
            />
          ) : (
            <OtherStep server={server} onServer={setServer} onHowTo={() => openLink(RELAY_DOCS_URL)} />
          )}
          {notice ? <RepoNotice notice={notice} /> : null}
        </DialogBody>
        <DialogFooter>
          {showAccount ? (
            <>
              <Button size={36} isDisabled={busy} hint="Press to sign out on this browser" onPress={() => void signOut()}>
                Sign out
              </Button>
              <Button size={36} variant="primary" onPress={close}>
                Done
              </Button>
            </>
          ) : step === 'code' ? (
            <>
              <Button
                variant="ghost"
                size={36}
                hint="Press to sign in with a personal access token instead"
                onPress={() => {
                  setTask(null);
                  setNotice(null);
                  setGithubMode('token');
                }}
              >
                Use a token
              </Button>
              <Button size={36} onPress={close}>
                Cancel
              </Button>
            </>
          ) : step === 'token' ? (
            <>
              {isGithub && !codeUnavailable ? (
                <Button
                  variant="ghost"
                  size={36}
                  hint="Press to sign in with a code on GitHub instead"
                  onPress={() => {
                    setToken('');
                    setNotice(null);
                    setGithubMode('code');
                  }}
                >
                  Use a code
                </Button>
              ) : null}
              <Button size={36} onPress={close}>
                Cancel
              </Button>
              <Button size={36} variant="primary" type="submit" hint="Press to sign in with this token" isDisabled={busy || token.trim() === ''}>
                {busy ? 'Signing in…' : 'Sign in'}
              </Button>
            </>
          ) : (
            <>
              <Button size={36} onPress={close}>
                Cancel
              </Button>
              <Button size={36} variant="primary" isDisabled hint="Press to continue once a relay can reach this server">
                Continue
              </Button>
            </>
          )}
        </DialogFooter>
      </form>
    </Modal>
  );
}

/** The other hosts' accounts, or `null` where the shell has none (the desktop). */
function useHostAccounts(): Readonly<Record<GitHostId, HostAccountState>> | null {
  const services = useServices();
  const store = services.accounts.hosts;
  const value = useObservable(store ?? NO_HOSTS);
  return store ? value : null;
}

const NO_HOSTS_VALUE = {
  gitlab: { status: 'signed-out' },
  bitbucket: { status: 'signed-out' },
  azure: { status: 'signed-out' },
  codeberg: { status: 'signed-out' },
} as const;
const NO_HOSTS = { get: () => NO_HOSTS_VALUE, subscribe: () => () => {} };

function CodeStep({
  github,
  running,
  copied,
  onCopy,
  onOpenGitHub,
  canStay,
  onStay,
}: {
  readonly github: GitHubAccountState;
  readonly running: boolean;
  readonly copied: boolean;
  readonly onCopy: (code: string) => void;
  readonly onOpenGitHub: (code: string, page: string) => void;
  readonly canStay: boolean;
  readonly onStay: (on: boolean) => void;
}) {
  const code = github.status === 'signing-in' ? github.userCode : undefined;
  const page = github.status === 'signing-in' ? github.verificationUri : undefined;
  const stay = github.status === 'signing-in' ? github.staySignedIn === true : false;
  return (
    <div className="ge-web-sign-in__step">
      <p className="ge-repo-dialog__message">Enter this code on GitHub to connect GitEdit.md. GitEdit.md never sees your GitHub password.</p>
      {code && running ? (
        <>
          <div className="ge-web-sign-in__code-row">
            <p className="ge-web-sign-in__code" aria-label={`Code ${code}`}>
              {code}
            </p>
            <IconButton icon="copy" size={32} label="Copy code" hint="Press to copy the code" onPress={() => onCopy(code)} />
          </div>
          {page ? (
            <Button
              size={36}
              variant="primary"
              grow
              autoFocus
              hint="Press to copy the code and open GitHub in a new tab"
              onPress={() => onOpenGitHub(code, page)}
            >
              {copied ? 'Open GitHub again' : 'Copy code and open GitHub'}
            </Button>
          ) : null}
          <div role="status" className="ge-repo-dialog__message ge-repo-dialog__waiting">
            <Spinner label="Waiting for GitHub" />
            {copied ? 'Code copied. Paste it on GitHub and confirm; this tab continues by itself.' : 'Waiting for you to enter the code on GitHub…'}
          </div>
        </>
      ) : running ? (
        <div role="status" className="ge-repo-dialog__message ge-repo-dialog__waiting">
          <Spinner label="Starting sign-in" /> Starting sign-in…
        </div>
      ) : null}
      <Callout tone="warning" icon="alert-triangle" label="Only enter your own code">
        Only enter a code you see here. Never enter a code that someone sent you: it would give them your GitHub account.
      </Callout>
      {canStay ? (
        <Checkbox isSelected={stay} isDisabled={!running} onChange={onStay} className="ge-web-sign-in__stay">
          <span className="ge-web-sign-in__stay-text">
            <span className="ge-web-sign-in__stay-title">Stay signed in on this browser</span>
            <span className="ge-web-sign-in__stay-hint">
              Otherwise you are signed out when you close the browser, or after 8 hours. Leave it off on a shared computer.
            </span>
          </span>
        </Checkbox>
      ) : null}
    </div>
  );
}

function TokenStep({
  host,
  token,
  busy,
  unavailable,
  onToken,
  onCreate,
}: {
  readonly host: TokenHostId;
  readonly token: string;
  readonly busy: boolean;
  readonly unavailable: boolean;
  readonly onToken: (v: string) => void;
  readonly onCreate: (url: string) => void;
}) {
  const info = tokenInfo(host);
  return (
    <div className="ge-web-sign-in__step">
      <p className="ge-repo-dialog__message">
        {unavailable ? 'Signing in by code is not available here. ' : ''}
        Sign in to {info.name} with a personal access token. Git uses it to pull and push.
      </p>
      <TextField
        label="Personal access token"
        type="password"
        mono
        name="token"
        value={token}
        onChange={onToken}
        isDisabled={busy}
        autoComplete="off"
        spellCheck="false"
        description={
          <>
            {info.tokenHint}{' '}
            <TextLink hint={`Press to make a token on ${info.name}`} onPress={() => onCreate(info.tokenUrl)}>
              Create a token
            </TextLink>
          </>
        }
      />
      <p className="ge-web-sign-in__kept">
        <Icon name="lock" size={14} strokeWidth={1.9} />
        The token is encrypted and kept only in this browser.
      </p>
    </div>
  );
}

function OtherStep({ server, onServer, onHowTo }: { readonly server: string; readonly onServer: (v: string) => void; readonly onHowTo: () => void }) {
  return (
    <div className="ge-web-sign-in__step">
      <TextField
        label="Server address"
        mono
        name="server"
        value={server}
        onChange={onServer}
        placeholder="https://git.example.com"
        autoComplete="off"
        spellCheck="false"
      />
      <p className="ge-web-sign-in__relay">
        <Icon name="info" size={16} strokeWidth={1.9} />
        <span>
          Our relay connects only to public git hosts. For your company’s own server, ask your IT team to run the GitEdit.md relay and give you its address.{' '}
          <TextLink hint="Press to read how to run the relay" onPress={onHowTo}>
            How to run it
          </TextLink>
        </span>
      </p>
    </div>
  );
}

/** Signed in (not designed): who, and for GitHub by code where to choose repositories and how long it lasts. */
function SignedIn({
  host,
  github,
  login,
  now,
  onChooseRepositories,
}: {
  readonly host: TokenHostId;
  readonly github: GitHubAccountState;
  readonly login: string;
  readonly now: Date;
  readonly onChooseRepositories: (url: string) => void;
}) {
  const name = tokenInfo(host).name;
  const gh = host === 'github' && github.status === 'signed-in' ? github : null;
  return (
    <div className="ge-web-sign-in__step">
      <p className="ge-repo-dialog__message">
        {login ? (
          <>
            Signed in to {name} as <strong className="ge-repo-dialog__login">{login}</strong>.
          </>
        ) : (
          <>A token for {name} is kept in this browser.</>
        )}{' '}
        GitEdit.md uses it to pull and push.
      </p>
      {gh?.method === 'browser' ? (
        <p className="ge-repo-dialog__message">
          {gh.staySignedIn
            ? 'You stay signed in on this browser.'
            : gh.expiresAt !== undefined
              ? `You stay signed in until ${formatTime(gh.expiresAt, now)} or until you close the browser.`
              : 'You stay signed in until you close the browser, for 8 hours at most.'}
        </p>
      ) : null}
      {gh?.accessUrl ? (
        <>
          <p className="ge-repo-dialog__message">
            GitEdit.md can reach only repositories you give it access to on GitHub. If a repository does not open or a push is refused, add it there. An
            organization's repositories need an owner of the organization to give access; anyone else can send them a request from that page.
          </p>
          <Button size={36} hint="Press to choose on GitHub which repositories GitEdit.md may use" onPress={() => onChooseRepositories(gh.accessUrl!)}>
            Choose repositories
          </Button>
        </>
      ) : null}
      {/* Signing out leaves the downloaded repositories (F58 security review, S1): where they go instead. */}
      <p className="ge-web-sign-in__keep">Repositories you opened stay in this browser when you sign out. Remove them on the start page.</p>
    </div>
  );
}

/** `18:40`, or `tomorrow 09:10` (the sign-in lasts 8 hours). */
function formatTime(at: number, now: Date): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === now.toDateString() ? time : `tomorrow ${time}`;
}
