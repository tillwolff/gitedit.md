import { useEffect, useEffectEvent, useRef, useState, type DragEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { formatShortcut, type OsId } from '@gitedit/platform';
import { Button, Chip, Icon, IconButton, Logo, SearchField, cx } from '@gitedit/ui';
import { useObservable, useServices } from '../../services/context';
import { recentLabel } from '../../services/format';
import type { GitHubAccountState, GitProgramService, RecentRepository } from '../../services/types';
import { navigate } from '../../router';
import { useUiStore } from '../../store';
import { WelcomeUpdateEntry } from '../../shell/UpdateEntry';
import { AboutDialog, CloneDialog, GitHubSignInDialog, RepoNotice, useRepositoryOpener } from '../../dialogs/repo';
import './welcome.css';

type WelcomeDialog = 'clone' | 'sign-in' | 'about';

/**
 * Welcome · recent repositories (design-specs/Welcome.md). The start screen while no repository is open.
 * - Open folder… (Ctrl/⌘ O): native dialog → open; not a repository → git init prompt (FR-REPO-01); no docs root →
 *   Setup (FR-REPO-05); otherwise the page view at the stored docs root and branch.
 * - Clone repository… (FR-REPO-02), Sign in to GitHub (FR-REPO-03), Settings, Help (About with the logo credit).
 * - Not on the board: "Update to …" before Settings once a downloaded update is ready (D-35; Welcome has no status bar).
 * - Recent repositories with docs-root and branch chips and relative times, filterable (FR-REPO-04). Not on the board:
 *   each row can be removed from the list (the x that replaces the time on hover and focus, or Delete on the row);
 *   the folder itself is not touched.
 * - Drop a folder anywhere on the screen (FR-REPO-01). Local-first note (NFR-08).
 * - A folder the desktop shell was asked to open (command line, second launch; `requestOpenRepository`) opens like
 *   Open folder…, with the same notices and git init prompt.
 * The filled repository tile marks the active row: the most recent one, then the row under the pointer or focus.
 */
export function WelcomeScreen() {
  const services = useServices();
  const info = services.app.info;
  const recent = useObservable(services.repositories.recent);
  const github = useObservable(services.accounts.github);
  const [dialog, setDialog] = useState<WelcomeDialog | null>(null);
  const opener = useRepositoryOpener({ onSignIn: () => setDialog('sign-in') });
  const [filter, setFilter] = useState('');
  const [active, setActive] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  const listRef = useRef<HTMLUListElement>(null);
  const now = info.now();

  const q = filter.trim().toLowerCase();
  const shown = q ? recent.filter((r) => r.displayName.toLowerCase().includes(q) || r.displayPath.toLowerCase().includes(q)) : recent;
  const activeIndex = Math.min(active, Math.max(0, shown.length - 1));

  // Ctrl/⌘ O opens the folder dialog while Welcome is showing and no dialog is open.
  const onOpenShortcut = useEffectEvent(() => {
    if (!dialog && !opener.dialogs) void opener.openFolder();
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = info.os === 'mac' ? e.metaKey : e.ctrlKey;
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        onOpenShortcut();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [info.os]);

  // A folder the shell asked to open (`requestOpenRepository`: command line, second launch) takes the Open folder… path.
  const pendingOpen = useUiStore((s) => s.pendingOpen);
  const onPendingOpen = useEffectEvent((absPath: string) => void opener.openPath(absPath));
  useEffect(() => {
    if (pendingOpen === null) return;
    useUiStore.getState().setPendingOpen(null);
    onPendingOpen(pendingOpen);
  }, [pendingOpen]);

  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const onDragEnter = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragOver(true);
  };
  const onDragOver = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragOver(false);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDragOver(false);
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    const entry = e.dataTransfer.items?.[0]?.webkitGetAsEntry?.() ?? null;
    if (entry?.isFile) {
      opener.showNotice({ tone: 'info', message: 'Drop a folder, not a file.' });
      return;
    }
    const path = services.repositories.pathForDroppedFile(file);
    if (!path) {
      opener.showNotice({ tone: 'info', message: 'Dropping a folder works in the desktop app. Use Open folder… instead.' });
      return;
    }
    void opener.openPath(path);
  };

  const signIn = signInLook(github);

  /** Takes a repository off the list (every worktree of it; the folder stays) and keeps the focus in the list. */
  const removeRecent = async (repo: RecentRepository, index: number, refocus: boolean) => {
    try {
      await services.repositories.removeRecent(repo.id);
    } catch {
      opener.showNotice({ tone: 'warning', message: `${repo.displayName} could not be removed from the list. Try again.` });
      return;
    }
    opener.showNotice({ tone: 'info', message: `Removed ${repo.displayName} from recent repositories. Its folder was not changed.` });
    if (!refocus) return;
    requestAnimationFrame(() => {
      const rows = listRef.current?.querySelectorAll<HTMLButtonElement>('.ge-start__repo');
      rows?.[Math.min(index, rows.length - 1)]?.focus();
    });
  };

  return (
    <div
      className={cx('ge-start', dragOver && 'is-drag-over')}
      data-testid="screen-welcome"
      aria-busy={opener.busy}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <header className="ge-start__header ge-titlebar ge-titlebar--end">
        <Logo size={30} />
        <div className="ge-start__header-actions">
          <WelcomeUpdateEntry />
          <Button variant="ghost" hint="Press to open settings" onPress={() => navigate({ screen: 'settings' })}>
            Settings
          </Button>
          <Button variant="ghost" hint="Press to open help" onPress={() => setDialog('about')}>
            Help
          </Button>
        </div>
      </header>

      <div className="ge-start__body">
        <div className="ge-start__row">
          <section aria-labelledby="welcome-title" className="ge-start__intro">
            <h1 id="welcome-title" className="ge-start__title">
              Docs that live in git.
            </h1>
            <p className="ge-start__lead">Edit Markdown like a wiki. Every page stays a plain file in your repository, reviewed like code.</p>
            <div className="ge-start__actions">
              <Button
                variant="primary"
                size={48}
                icon="folder"
                iconSize={18}
                shortcut={formatShortcut(info.os, ['Mod', 'O'])}
                onPress={() => void opener.openFolder()}
              >
                Open folder…
              </Button>
              <Button
                variant="secondary"
                size={48}
                icon="download"
                iconSize={18}
                trailing="HTTPS or SSH"
                isDisabled={!info.capabilities.clone}
                onPress={() => setDialog('clone')}
              >
                Clone repository…
              </Button>
              <Button
                variant="secondary"
                size={48}
                icon="key"
                iconSize={18}
                trailing={signIn.hint}
                isDisabled={github.status === 'unavailable'}
                className="ge-start__sign-in"
                onPress={() => setDialog('sign-in')}
              >
                {signIn.label}
              </Button>
            </div>
            <p className="ge-start__privacy">
              <Icon name="lock" size={14} strokeWidth={1.9} />
              Local-first. Pages leave this computer only when you push or use AI.
            </p>
            {services.app.gitProgram ? <GitMissingNotice program={services.app.gitProgram} os={info.os} /> : null}
            {opener.notice ? (
              <div className="ge-start__notice">
                <RepoNotice notice={opener.notice} onDismiss={() => opener.showNotice(null)} />
              </div>
            ) : null}
          </section>

          <section aria-labelledby="recent-title" className="ge-start__recent">
            <div className="ge-start__recent-head">
              <h2 id="recent-title" className="ge-start__recent-title">
                Recent repositories
              </h2>
              {recent.length > 0 ? (
                <SearchField
                  variant="compact"
                  label="Filter repositories"
                  placeholder="Filter"
                  width={200}
                  value={filter}
                  onChange={(v) => {
                    setFilter(v);
                    setActive(0);
                  }}
                />
              ) : null}
            </div>
            {recent.length > 0 ? (
              <ul ref={listRef} className="ge-start__list">
                {shown.map((r, i) => (
                  <li key={r.id} className="ge-start__item">
                    <RecentRow
                      repo={r}
                      active={i === activeIndex}
                      now={now}
                      onActivate={() => setActive(i)}
                      onOpen={() => void opener.openRecent(r)}
                      onRemove={(refocus) => void removeRecent(r, i, refocus)}
                    />
                  </li>
                ))}
                {shown.length === 0 ? <li className="ge-start__empty">No repository matches “{filter.trim()}”.</li> : null}
              </ul>
            ) : null}
            <div className={cx('ge-start__drop', dragOver && 'is-over')} data-drop-target={dragOver ? '' : undefined}>
              <Icon name="upload" size={18} strokeWidth={1.8} />
              Drop a folder here to open it
            </div>
          </section>
        </div>
      </div>

      {dialog === 'clone' ? (
        <CloneDialog
          onClose={() => setDialog(null)}
          onSignIn={() => setDialog('sign-in')}
          onCloned={(result) => {
            setDialog(null);
            opener.land(result);
          }}
        />
      ) : null}
      {dialog === 'sign-in' ? <GitHubSignInDialog onClose={() => setDialog(null)} /> : null}
      {dialog === 'about' ? <AboutDialog onClose={() => setDialog(null)} /> : null}
      {opener.dialogs}
    </div>
  );
}

function RecentRow({
  repo,
  active,
  now,
  onActivate,
  onOpen,
  onRemove,
}: {
  readonly repo: RecentRepository;
  readonly active: boolean;
  readonly now: Date;
  readonly onActivate: () => void;
  readonly onOpen: () => void;
  /** `refocus`: removed from the keyboard, so the focus moves to the next row. */
  readonly onRemove: (refocus: boolean) => void;
}) {
  const time = recentLabel(repo.lastOpenedAt, now);
  const label = `${repo.displayName}, ${repo.displayPath}, docs root ${repo.docsRootLabel}${repo.lastBranch ? `, branch ${repo.lastBranch}` : ''}, opened ${time}`;
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== 'Delete' && !(e.key === 'Backspace' && (e.metaKey || e.ctrlKey))) return;
    e.preventDefault();
    onRemove(true);
  };
  return (
    <>
      <button
        type="button"
        aria-label={label}
        aria-keyshortcuts="Delete"
        className={cx('ge-start__repo', active && 'is-active')}
        onMouseEnter={onActivate}
        onFocus={onActivate}
        onClick={onOpen}
        onKeyDown={onKeyDown}
      >
        <span className={cx('ge-start__tile', active && 'is-filled')}>
          <Icon name="repo" size={18} strokeWidth={1.8} />
        </span>
        <span className="ge-start__repo-text">
          <span className="ge-start__repo-name">{repo.displayName}</span>
          <span className="ge-start__repo-path">{repo.displayPath}</span>
        </span>
        <Chip>{repo.docsRootLabel}</Chip>
        {repo.lastBranch ? <Chip icon="git-branch">{repo.lastBranch}</Chip> : null}
        <time className="ge-start__time" dateTime={repo.lastOpenedAt}>
          {time}
        </time>
      </button>
      <IconButton
        icon="x"
        size={28}
        label={`Remove ${repo.displayName} from recent repositories`}
        hint="Press to remove from recent repositories"
        className="ge-start__remove"
        onHoverStart={onActivate}
        onFocus={onActivate}
        onPress={() => onRemove(false)}
      />
    </>
  );
}

/** Label and trailing hint of the GitHub button per account state (signed-in state is not designed: show the login). */
function signInLook(state: GitHubAccountState): { readonly label: string; readonly hint: string } {
  switch (state.status) {
    case 'signed-in':
      return { label: state.login, hint: 'Signed in to GitHub' };
    case 'signing-in':
      return { label: 'Signing in to GitHub…', hint: state.userCode ? `Code ${state.userCode}` : 'for push and PRs' };
    case 'unavailable':
      return { label: 'Sign in to GitHub', hint: state.reason };
    default:
      return { label: 'Sign in to GitHub', hint: 'for push and PRs' };
  }
}

/** Where git is downloaded: the git project's page for Windows (Git for Windows), else its page for every system. */
const GIT_DOWNLOAD_URLS = { win: 'https://git-scm.com/download/win', other: 'https://git-scm.com/downloads' } as const;

/**
 * "GitEdit.md needs git" at start, before a folder is opened (Microsoft Store policy 10.4.1, D-53): git is installed
 * separately, and without it no repository opens. Asks for the git program once when the start screen shows (git may
 * have been installed since the app started); offers the download page and Settings › Git (to choose a git by hand).
 */
function GitMissingNotice({ program, os }: { readonly program: GitProgramService; readonly os: OsId }) {
  const services = useServices();
  const view = useObservable(program.state);
  useEffect(() => {
    program.refresh().catch(() => {});
  }, [program]);
  if (!view || view.inUse) return null;
  const name = os === 'win' ? 'Git for Windows' : 'git';
  return (
    <div className="ge-start__notice">
      <RepoNotice
        notice={{
          tone: 'warning',
          title: `${name} is not installed`,
          message: `GitEdit.md needs ${name}, installed separately. Install it, then open a folder.`,
          actions: [
            {
              label: `Download ${name}`,
              run: () => void services.system.openExternal(os === 'win' ? GIT_DOWNLOAD_URLS.win : GIT_DOWNLOAD_URLS.other).catch(() => {}),
            },
            { label: 'Choose git…', run: () => navigate({ screen: 'settings', section: 'git' }) },
          ],
        }}
      />
    </div>
  );
}
