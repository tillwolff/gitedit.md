import { useState } from 'react';
import { Button, Chip, Icon, Logo, SearchField, TextLink, cx } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import { recentLabel } from '../services/format';
import type { RecentRepository } from '../services/types';
import { navigate, useLocation, type WelcomeDialog } from '../router';
import { AboutDialog, RepoNotice, useRepositoryOpener } from '../dialogs/repo';
import { DESKTOP_DOWNLOAD_URL } from './invites';
import { WebHowItWorksDialog } from './WebHowItWorksDialog';
import { WebOpenRepoDialog } from './WebOpenRepoDialog';
import '../screens/welcome/welcome.css';
import './web.css';

/** The start page's promise (WebStart board; the web plan asks for exactly these words). */
export const WEB_PRIVACY_TEXT =
  "GitEdit doesn't store or have access to your files. Your git actions are encrypted, so we can't read any data that goes through our servers.";

/**
 * The web app's start page (WebStart board; replaces Welcome when `app.info.shell` is `web`, D-60):
 * - Header: How this works (the WebHowItWorks dialog, `#/welcome?dialog=how-it-works`), Desktop app (the website's downloads), Settings, Help.
 * - Open repository… (WebOpenRepo, `#/welcome?dialog=open-repository`): a public repository by its HTTPS address, downloaded into this browser. Signing in
 *   comes in a later phase of the web plan.
 * - Open local folder… (Experimental; only where the browser can open folders of the computer, `web.localFolders`: Chrome
 *   and Edge): the browser's folder picker, then the folder opens in place, read-only for now (the local folder mode, F59).
 * - The privacy promise with "How this works".
 * - Repositories in this browser (git host, branch, last opened), filterable; on a first visit the demo instead.
 * - AI is in the desktop app.
 */
export function WebStart() {
  const services = useServices();
  const web = services.app.web;
  const recent = useObservable(services.repositories.recent);
  const { route } = useLocation();
  // Open repository and How this works are in the URL (the gallery links to them); Help is not.
  const dialog: WelcomeDialog | null = route.screen === 'welcome' ? (route.dialog ?? null) : null;
  const showDialog = (d: WelcomeDialog | null) => navigate(d === null ? { screen: 'welcome' } : { screen: 'welcome', dialog: d }, { replace: d === null });
  const [aboutOpen, setAboutOpen] = useState(false);
  const opener = useRepositoryOpener();
  const [filter, setFilter] = useState('');
  const [active, setActive] = useState(0);
  const now = services.app.info.now();

  const q = filter.trim().toLowerCase();
  const shown = q ? recent.filter((r) => r.displayName.toLowerCase().includes(q) || r.displayPath.toLowerCase().includes(q)) : recent;
  const activeIndex = Math.min(active, Math.max(0, shown.length - 1));
  const openDesktopPage = () => void services.system.openExternal(DESKTOP_DOWNLOAD_URL).catch(() => {});

  return (
    <div className="ge-start ge-web-start" data-testid="screen-web-start" aria-busy={opener.busy}>
      <header className="ge-start__header ge-titlebar ge-titlebar--end">
        <Logo size={30} />
        <div className="ge-start__header-actions">
          <Button variant="ghost" hint="Press to see how GitEdit.md works in your browser" onPress={() => showDialog('how-it-works')}>
            How this works
          </Button>
          <Button variant="ghost" hint="Press to open the desktop app's downloads" onPress={openDesktopPage}>
            Desktop app
          </Button>
          <Button variant="ghost" hint="Press to open settings" onPress={() => navigate({ screen: 'settings' })}>
            Settings
          </Button>
          <Button variant="ghost" hint="Press to open help" onPress={() => setAboutOpen(true)}>
            Help
          </Button>
        </div>
      </header>

      <div className="ge-start__body ge-web-start__body">
        <div className="ge-start__row">
          <section aria-labelledby="web-start-title" className="ge-start__intro">
            <h1 id="web-start-title" className="ge-start__title">
              Docs that live in git.
            </h1>
            <p className="ge-start__lead">Edit Markdown like a wiki, right in your browser. Every page stays a plain file in your repository.</p>
            <div className="ge-start__actions ge-web-start__actions">
              <Button variant="primary" size={48} icon="download" iconSize={18} trailing="HTTPS URL" onPress={() => showDialog('open-repository')}>
                Open repository…
              </Button>
              {web?.localFolders ? (
                <Button variant="secondary" size={48} icon="folder" iconSize={18} trailing="Experimental" onPress={() => void opener.openFolder()}>
                  Open local folder…
                </Button>
              ) : null}
            </div>
            <p className="ge-web-start__hosts">
              GitHub, GitLab, Bitbucket, Azure DevOps, Codeberg or any HTTPS git server. Public repositories open without signing in.
            </p>
            <div className="ge-web-start__privacy">
              <Icon name="lock" size={18} strokeWidth={1.8} />
              <div className="ge-web-start__privacy-text">
                <p>{WEB_PRIVACY_TEXT}</p>
                <TextLink hint="Press to see how GitEdit.md works in your browser" onPress={() => showDialog('how-it-works')}>
                  How this works
                </TextLink>
              </div>
            </div>
            {opener.notice ? (
              <div className="ge-start__notice">
                <RepoNotice notice={opener.notice} onDismiss={() => opener.showNotice(null)} />
              </div>
            ) : null}
          </section>

          <section aria-labelledby="web-recent-title" className="ge-start__recent">
            <div className="ge-start__recent-head">
              <h2 id="web-recent-title" className="ge-start__recent-title">
                Repositories in this browser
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
              <>
                <ul className="ge-start__list">
                  {shown.map((r, i) => (
                    <li key={r.id} className="ge-start__item">
                      <WebRecentRow repo={r} active={i === activeIndex} now={now} onActivate={() => setActive(i)} onOpen={() => void opener.openRecent(r)} />
                    </li>
                  ))}
                  {shown.length === 0 ? <li className="ge-start__empty">No repository matches “{filter.trim()}”.</li> : null}
                </ul>
                <p className="ge-web-start__note">Pushed work is safe on your git host. Work you haven’t pushed lives only in this browser.</p>
              </>
            ) : (
              <>
                <div className="ge-web-start__demo">
                  <span className="ge-start__tile is-filled">
                    <Icon name="repo" size={18} strokeWidth={1.8} />
                  </span>
                  <div className="ge-web-start__demo-text">
                    <h3>Try it with the demo repository</h3>
                    <p>
                      A small sample wiki, made in this browser. Edit pages, commit, make a branch and merge it. Nothing to sign in to, and nothing leaves your
                      computer.
                    </p>
                  </div>
                  {web ? (
                    <Button variant="primary" size={36} hint="Press to open the demo repository" onPress={() => web.openDemo()}>
                      Open the demo
                    </Button>
                  ) : null}
                </div>
                <p className="ge-web-start__note">Repositories you open are kept in this browser, so they open fast and work offline.</p>
              </>
            )}
            <div className="ge-web-start__desktop">
              <span className="ge-start__tile">
                <Icon name="monitor" size={18} strokeWidth={1.8} />
              </span>
              <span className="ge-web-start__desktop-text">
                <span className="ge-web-start__desktop-title">AI is in the desktop app</span>
                <span>An agent beside the page, suggested commit messages, and Claude Code or Cursor through MCP.</span>
              </span>
              <Button size={32} hint="Press to open the desktop app's downloads" onPress={openDesktopPage}>
                Get the desktop app
              </Button>
            </div>
          </section>
        </div>
      </div>

      {dialog === 'open-repository' ? (
        <WebOpenRepoDialog
          onClose={() => showDialog(null)}
          onOpened={(result) => {
            showDialog(null);
            opener.land(result);
          }}
        />
      ) : null}
      {dialog === 'how-it-works' ? <WebHowItWorksDialog onClose={() => showDialog(null)} /> : null}
      {aboutOpen ? <AboutDialog onClose={() => setAboutOpen(false)} /> : null}
      {opener.dialogs}
    </div>
  );
}

/** A repository in this browser: name, git host, branch, when it was last opened (WebStart board). */
function WebRecentRow({
  repo,
  active,
  now,
  onActivate,
  onOpen,
}: {
  readonly repo: RecentRepository;
  readonly active: boolean;
  readonly now: Date;
  readonly onActivate: () => void;
  readonly onOpen: () => void;
}) {
  const time = recentLabel(repo.lastOpenedAt, now);
  const label = `${repo.displayName}, ${repo.displayPath}${repo.lastBranch ? `, branch ${repo.lastBranch}` : ''}, opened ${time}`;
  return (
    <button
      type="button"
      aria-label={label}
      className={cx('ge-start__repo', active && 'is-active')}
      onMouseEnter={onActivate}
      onFocus={onActivate}
      onClick={onOpen}
    >
      <span className={cx('ge-start__tile', active && 'is-filled')}>
        <Icon name="repo" size={18} strokeWidth={1.8} />
      </span>
      <span className="ge-start__repo-text">
        <span className="ge-start__repo-name">{repo.displayName}</span>
        <span className="ge-start__repo-path">{repo.displayPath}</span>
      </span>
      {repo.lastBranch ? <Chip icon="git-branch">{repo.lastBranch}</Chip> : null}
      <time className="ge-start__time" dateTime={repo.lastOpenedAt}>
        {time}
      </time>
    </button>
  );
}
