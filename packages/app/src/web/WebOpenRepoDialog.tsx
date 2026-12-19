import { useEffect, useRef, useState, type FormEvent } from 'react';
import { isAbortError, isGitEditError, type Task } from '@gitedit/platform';
import { Button, DialogBody, DialogFooter, DialogHeader, Icon, Modal, ProgressBar, TextField, type IconName } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import type { GitHubAccountState, OpenResult } from '../services/types';
import { RepoNotice, noticeFromError, type RepoNoticeState } from '../dialogs/repo/RepoNotice';
import { gitHostLabel, httpsForSsh, isWebRepoAddressTooLong, webRepoFolder } from './repoFolders';
import type { SignInHost } from '../router';
import '../dialogs/repo/repo-dialogs.css';
import './web.css';

export interface WebOpenRepoDialogProps {
  readonly onClose: () => void;
  /** The repository was downloaded (or was already in this browser) and opened. */
  readonly onOpened: (result: OpenResult) => void;
  /** Prefilled address (tests). */
  readonly initialUrl?: string;
  /**
   * A private repository needs a sign-in: opens Sign in (WebSignIn) for its git host. `url` is the address in the field,
   * for the dialog to come back with once the sign-in is done or cancelled.
   */
  readonly onSignIn?: (host: SignInHost, url: string) => void;
  /** Opens `initialUrl` right away (back from the sign-in it needed, with the account now signed in). */
  readonly autoOpen?: boolean;
}

/** The Sign in dialog's host for a repository address (`other` for hosts it has no chip for). */
export function signInHostOf(url: string): SignInHost {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return 'github';
  }
  const known: Record<string, SignInHost> = {
    'github.com': 'github',
    'gitlab.com': 'gitlab',
    'bitbucket.org': 'bitbucket',
    'dev.azure.com': 'azure',
    'codeberg.org': 'codeberg',
  };
  return known[host] ?? 'other';
}

/** What the address field holds: an HTTPS address to open, an SSH address (offer the HTTPS one), or neither. */
export type WebAddressCheck =
  | { readonly kind: 'empty' }
  | { readonly kind: 'ok'; readonly url: string; readonly hint: string; readonly name: string }
  | { readonly kind: 'ssh'; readonly https: string | null }
  | { readonly kind: 'invalid' }
  /** An address too long to name a folder in the browser's storage by. */
  | { readonly kind: 'too-long' };

/** Checks an address as the WebOpenRepo board shows it (`GitHub · acme/platform` under the field). */
export function checkWebAddress(raw: string): WebAddressCheck {
  const value = raw.trim();
  if (value === '') return { kind: 'empty' };
  const https = httpsForSsh(value);
  if (https !== null) return { kind: 'ssh', https: webRepoFolder(https) ? https : null };
  if (/^https:\/\//i.test(value) && isWebRepoAddressTooLong(value)) return { kind: 'too-long' };
  if (!/^https:\/\//i.test(value) || webRepoFolder(value) === null) return { kind: 'invalid' };
  const u = new URL(value);
  const parts = u.pathname
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split('/')
    .filter((p) => p !== '');
  const name = parts.slice(-2).join('/');
  return { kind: 'ok', url: value, name, hint: `${gitHostLabel(u.host)} · ${name}` };
}

/**
 * The notice for a GitHub repository that the GitEdit.md GitHub App cannot reach (F3, D-60): signed in through the app,
 * GitHub refuses (401/403) or hides (404) every repository the app is not installed on, such as a private repository of
 * an organization whose owners have not approved the app. Signing in again cannot help; the notice says where access
 * is given ("Choose repositories", the app's install page) and that in an organization only an owner can give it (a
 * member's choice there becomes a request to the owners). `null` for any other failure.
 */
export function gitHubAppAccessNotice(
  err: unknown,
  url: string,
  github: GitHubAccountState,
  handlers: { readonly chooseRepositories: (accessUrl: string) => void; readonly retry: () => void },
): RepoNoticeState | null {
  if (signInHostOf(url) !== 'github' || github.status !== 'signed-in' || !github.accessUrl) return null;
  const refused = isGitEditError(err, 'AUTH_FAILED');
  const hidden = isGitEditError(err, 'NOT_FOUND') && err.details?.['reason'] !== 'maybe-private';
  if (!refused && !hidden) return null;
  const check = checkWebAddress(url);
  const owner = check.kind === 'ok' ? (check.name.split('/')[0] ?? '') : '';
  const accessUrl = github.accessUrl;
  return {
    tone: 'warning',
    title: 'GitEdit.md has no access to this repository',
    message:
      (hidden ? 'If the address is right, GitEdit.md has not been given access to this repository yet. ' : '') +
      `GitHub lets GitEdit.md reach only the repositories you choose. Press Choose repositories, pick ${owner ? `${owner} and ` : ''}this repository, then open it again. ` +
      'For an organization, only its owners can give access; anyone else sends them a request from the same page.',
    actions: [
      { label: 'Choose repositories', run: () => handlers.chooseRepositories(accessUrl) },
      { label: 'Retry', run: handlers.retry },
    ],
  };
}

const FACTS: readonly { readonly icon: IconName; readonly text: string }[] = [
  { icon: 'files', text: 'GitEdit.md downloads your pages, images and diagrams with their history, not the rest of the code.' },
  { icon: 'monitor', text: 'It keeps them in this browser, so they open fast and you can read them offline.' },
  { icon: 'eye', text: 'Public repositories open without signing in. You can edit and commit right away; sign in when you want to push.' },
];

/**
 * Open repository (WebOpenRepo board, 560 wide; the start page's "Open repository…", D-60): the HTTPS address of a
 * repository, which is downloaded into this browser (a sparse clone: pages, images and diagrams with their history)
 * and opened. An SSH address gets the HTTPS address of the same repository offered instead; an address already in
 * this browser opens what is there. The download shows its progress and can be stopped (nothing is kept). The docs
 * root is the one Setup would suggest, kept in this browser only (scope `local`): the repository is not changed.
 */
export function WebOpenRepoDialog({ onClose, onOpened, initialUrl = '', onSignIn, autoOpen = false }: WebOpenRepoDialogProps) {
  const services = useServices();
  const github = useObservable(services.accounts.github);
  const [url, setUrl] = useState(initialUrl);
  const [task, setTask] = useState<Task<OpenResult> | null>(null);
  const [opening, setOpening] = useState(false);
  const [notice, setNotice] = useState<RepoNoticeState | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  /** The automatic open after a sign-in runs once, also when an effect runs twice (React's strict mode). */
  const autoOpened = useRef(false);
  const check = checkWebAddress(url);
  const running = task !== null || opening;

  useEffect(() => {
    formRef.current?.querySelector<HTMLInputElement>('input[name="url"]')?.focus();
  }, []);

  /** Opens the repository at `dest`, choosing the suggested docs root when it has none yet (kept in this browser). */
  const finish = async (result: OpenResult, dest: string): Promise<OpenResult> => {
    if (result.kind !== 'needs-docs-root') return result;
    const candidates = await services.repositories.docsRootCandidates(dest);
    const root = (candidates.find((c) => c.suggested) ?? candidates[0])?.path ?? '';
    return services.repositories.confirmDocsRoot(dest, { root, scope: 'local' });
  };

  const start = async () => {
    if (check.kind !== 'ok' || running) return;
    setNotice(null);
    setOpening(true);
    let dest = '';
    try {
      dest = await services.repositories.suggestCloneDestination(check.url);
      const known = services.repositories.recent.get().find((r) => r.absPath === dest);
      if (known) {
        onOpened(await services.repositories.openRecent(known.id));
        return;
      }
      const t = services.repositories.clone({ url: check.url, destination: dest });
      setTask(t);
      let result: OpenResult;
      try {
        result = await t.result;
      } catch (err) {
        // Downloaded before, but no longer on the list: open what this browser has.
        if (!isGitEditError(err, 'ALREADY_EXISTS')) throw err;
        result = await services.repositories.open(dest);
      }
      onOpened(await finish(result, dest));
    } catch (err) {
      setTask(null);
      if (isAbortError(err)) setNotice({ tone: 'info', message: 'Stopped. Nothing was kept in this browser.' });
      else {
        // Signed in through the GitEdit.md GitHub App, which is not installed where the repository is (an
        // organization's): signing in again would not help, giving the app access does.
        const appAccess =
          check.kind === 'ok'
            ? gitHubAppAccessNotice(err, check.url, github, {
                chooseRepositories: (page) => void services.system.openExternal(page).catch((e: unknown) => setNotice(noticeFromError(e, {}))),
                retry: () => void start(),
              })
            : null;
        if (appAccess) {
          setNotice(appAccess);
          return;
        }
        // A private repository: GitHub and the others answer 401, or 404 to whoever may not see it.
        const needsSignIn =
          isGitEditError(err, 'AUTH_REQUIRED', 'AUTH_FAILED') || (isGitEditError(err, 'NOT_FOUND') && err.details?.['reason'] === 'maybe-private');
        const signIn = onSignIn && needsSignIn && check.kind === 'ok' ? () => onSignIn(signInHostOf(check.url), url) : undefined;
        setNotice(
          noticeFromError(
            err,
            { retry: () => void start(), copyDetails: (text) => void services.system.copyText(text), ...(signIn ? { signIn } : {}) },
            signIn && isGitEditError(err, 'NOT_FOUND') ? [{ label: 'Sign in', run: signIn }] : [],
          ),
        );
      }
    } finally {
      setOpening(false);
    }
  };

  // Back from the sign-in this repository needed: open it again without asking for the address or another press.
  useEffect(() => {
    if (!autoOpen || autoOpened.current) return;
    autoOpened.current = true;
    void start();
    // Runs once, when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void start();
  };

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
      <DialogHeader title="Open repository" hideClose={running} />
      <form ref={formRef} className="ge-repo-dialog__form" onSubmit={submit} aria-busy={running}>
        <DialogBody>
          <TextField
            label="Repository address"
            mono
            name="url"
            value={url}
            onChange={(v) => {
              setUrl(v);
              setNotice(null);
            }}
            isDisabled={running}
            isInvalid={check.kind === 'ssh' || check.kind === 'invalid' || check.kind === 'too-long'}
            placeholder="https://github.com/acme/platform"
            description={
              check.kind === 'ok'
                ? check.hint
                : check.kind === 'empty'
                  ? 'The HTTPS address, as in the browser or the Clone button on your git host.'
                  : undefined
            }
            errorMessage={
              check.kind === 'ssh'
                ? 'Browsers can’t use SSH addresses. Use the HTTPS address of the same repository.'
                : check.kind === 'too-long'
                  ? 'This address is too long to keep the repository in the browser.'
                  : 'Use the HTTPS address of the repository, such as https://github.com/acme/platform.'
            }
            autoComplete="off"
            spellCheck="false"
          />
          {check.kind === 'ssh' && check.https ? (
            <button type="button" className="ge-web-open__suggest" title="Press to use this address" onClick={() => setUrl(check.https!)}>
              <span className="ge-web-open__suggest-text">
                <span className="ge-web-open__suggest-label">HTTPS address</span>
                <span className="ge-web-open__suggest-url">{check.https}</span>
              </span>
              <span className="ge-web-open__suggest-button">Use this address</span>
            </button>
          ) : null}
          {!running && check.kind !== 'ssh' ? (
            <ul className="ge-web-open__facts">
              {FACTS.map((f) => (
                <li key={f.icon}>
                  <Icon name={f.icon} size={16} strokeWidth={1.8} />
                  <span>{f.text}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {task ? <WebOpenProgress task={task} name={check.kind === 'ok' ? check.name : ''} /> : null}
          {notice ? <RepoNotice notice={notice} /> : null}
        </DialogBody>
        <DialogFooter>
          {running ? (
            <Button size={36} hint="Press to stop; nothing is kept" isDisabled={!task?.cancellable} onPress={() => task?.cancel('Stopped by the user')}>
              Cancel
            </Button>
          ) : (
            <Button size={36} onPress={onClose}>
              Cancel
            </Button>
          )}
          <Button size={36} variant="primary" type="submit" isDisabled={running || check.kind !== 'ok'}>
            {running ? 'Opening…' : 'Open'}
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}

/** The download's progress (WebOpenRepo board, "downloading"): what it does, how far, and that closing the tab stops it. */
function WebOpenProgress({ task, name }: { readonly task: Task<OpenResult>; readonly name: string }) {
  const progress = useObservable(task.progress);
  const title = name ? `Downloading ${name}` : 'Downloading';
  const phase = progress.message ?? 'Connecting';
  const percent = progress.fraction !== undefined ? Math.round(progress.fraction * 100) : null;
  return (
    <div className="ge-repo-dialog__progress" aria-live="polite">
      <div className="ge-repo-dialog__progress-line">
        <span>{title}</span>
        <span className="ge-repo-dialog__progress-phase">
          {phase}
          {percent !== null ? ` · ${percent}%` : ''}
        </span>
      </div>
      <ProgressBar label={title} value={percent ?? 0} isIndeterminate={percent === null} valueLabel={phase} />
      <span className="ge-web-open__keep">You can keep this tab in the background. Closing it stops the download; nothing is kept.</span>
    </div>
  );
}
