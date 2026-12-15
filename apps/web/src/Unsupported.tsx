import { useState } from 'react';
import { Logo } from '@gitedit/ui';
import type { BrowserName } from './support';
import './unsupported.css';

/** The website's downloads and home page. */
const DOWNLOAD_URL = 'https://gitedit.md/#download';
const WEBSITE_URL = 'https://gitedit.md';

const UPDATE: Record<BrowserName, { readonly lead: string; readonly url: string | null }> = {
  Safari: {
    lead: 'GitEdit.md needs Safari 26 or later for the protections that keep your sign-in safe. Safari 26 runs on macOS 14 and later. On an older Mac, open GitEdit.md in Chrome, Edge or Firefox.',
    url: 'https://support.apple.com/en-us/102665',
  },
  Firefox: {
    lead: 'GitEdit.md needs a newer Firefox for the protections that keep your sign-in safe and for storing repositories in the browser.',
    url: 'https://support.mozilla.org/kb/update-firefox-latest-release',
  },
  Chrome: {
    lead: 'GitEdit.md needs a newer Chrome for the protections that keep your sign-in safe and for storing repositories in the browser.',
    url: 'https://support.google.com/chrome/answer/95414',
  },
  Edge: {
    lead: 'GitEdit.md needs a newer Edge for the protections that keep your sign-in safe and for storing repositories in the browser.',
    url: 'https://www.microsoft.com/edge/download',
  },
  browser: {
    lead: 'GitEdit.md needs a current version of Chrome, Edge, Firefox or Safari for the protections that keep your sign-in safe and for storing repositories in the browser.',
    url: null,
  },
};

/** Shown instead of the app when the browser lacks what it needs (WebUnsupportedBrowser board). */
export function UnsupportedBrowser({ browser }: { readonly browser: BrowserName }) {
  const copy = UPDATE[browser];
  return (
    <div className="ge-unsupported" data-testid="unsupported-browser">
      <header className="ge-unsupported__header">
        <Logo size={30} />
      </header>
      <main className="ge-unsupported__main">
        <section aria-labelledby="ge-unsupported-title" className="ge-unsupported__card">
          <h1 id="ge-unsupported-title" className="ge-unsupported__title">
            {browser === 'browser' ? 'Update your browser to use GitEdit.md' : `Update ${browser} to use GitEdit.md`}
          </h1>
          <p className="ge-unsupported__lead">{copy.lead}</p>
          <div className="ge-unsupported__actions">
            {copy.url ? (
              <a className="ge-unsupported__primary" href={copy.url} target="_blank" rel="noreferrer">
                {browser === 'browser' ? 'How to update' : `How to update ${browser}`}
              </a>
            ) : null}
            <a className={copy.url ? 'ge-unsupported__secondary' : 'ge-unsupported__primary'} href={DOWNLOAD_URL} target="_blank" rel="noreferrer">
              Get the desktop app
            </a>
          </div>
        </section>
      </main>
    </div>
  );
}

/** Shown instead of the app on phones and tablets (WebUnsupported board). */
export function PhoneOrTablet() {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(location.href).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  return (
    <div className="ge-unsupported ge-unsupported--phone" data-testid="unsupported-phone">
      <Logo size={26} />
      <main className="ge-unsupported__phone-main">
        <span className="ge-unsupported__icon" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="4" width="18" height="12" rx="2" />
            <path d="M8 20h8" />
            <path d="M12 16v4" />
          </svg>
        </span>
        <h1 className="ge-unsupported__title ge-unsupported__title--phone">Open GitEdit.md on a computer</h1>
        <p className="ge-unsupported__lead ge-unsupported__lead--phone">
          The web app works in Chrome, Edge, Firefox and Safari on a computer. Phones and tablets come later.
        </p>
        <div className="ge-unsupported__stack">
          <button type="button" className="ge-unsupported__primary" title="Press to copy this address, so you can open it on your computer" onClick={copy}>
            {copied ? 'Link copied' : 'Copy link'}
          </button>
          <a className="ge-unsupported__secondary" href={WEBSITE_URL}>
            About GitEdit.md
          </a>
        </div>
      </main>
    </div>
  );
}

/** Shown on `/demo` when the demo's code does not load (offline before the service worker kept it, or a new version replaced it). */
export function DemoNotLoaded() {
  return (
    <div className="ge-unsupported" data-testid="demo-not-loaded">
      <header className="ge-unsupported__header">
        <Logo size={30} />
      </header>
      <main className="ge-unsupported__main">
        <section aria-labelledby="ge-demo-failed-title" className="ge-unsupported__card">
          <h1 id="ge-demo-failed-title" className="ge-unsupported__title">
            The demo didn’t load
          </h1>
          <p className="ge-unsupported__lead">Check your internet connection, then reload the page.</p>
          <div className="ge-unsupported__actions">
            <button type="button" className="ge-unsupported__primary" title="Press to reload the page" onClick={() => location.reload()}>
              Reload
            </button>
          </div>
        </section>
      </main>
    </div>
  );
}

/**
 * Shown instead of the app when the browser gives this site no file storage (WebNoStorage): private windows of Safari
 * and Firefox. The demo keeps nothing, so it works there.
 */
export function NoFileStorage() {
  return (
    <div className="ge-unsupported" data-testid="no-file-storage">
      <header className="ge-unsupported__header">
        <Logo size={30} />
      </header>
      <main className="ge-unsupported__main">
        <section aria-labelledby="ge-no-storage-title" className="ge-unsupported__card">
          <h1 id="ge-no-storage-title" className="ge-unsupported__title">
            This window can’t keep repositories
          </h1>
          <p className="ge-unsupported__lead">
            GitEdit.md keeps the repositories you open in your browser, and this window gives websites no storage. Private windows do this. Open GitEdit.md in a
            normal window, or try the demo, which keeps nothing.
          </p>
          <div className="ge-unsupported__actions">
            <a className="ge-unsupported__primary" href="/demo">
              Try the demo
            </a>
            <a className="ge-unsupported__secondary" href={DOWNLOAD_URL} target="_blank" rel="noreferrer">
              Get the desktop app
            </a>
          </div>
        </section>
      </main>
    </div>
  );
}
