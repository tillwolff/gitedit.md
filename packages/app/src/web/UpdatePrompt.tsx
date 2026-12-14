import { useState } from 'react';
import { Button, TextLink } from '@gitedit/ui';
import { useObservable, useServices } from '../services/context';
import type { WebShellService } from '../services/types';
import './web.css';

/** The website's release notes. */
export const RELEASE_NOTES_URL = 'https://gitedit.md/release-notes';

/**
 * "A new version of GitEdit.md is ready" (WebEditorUpdate board): the web app's service worker installed a newer
 * version. "Reload to update" switches to it; "Later" hides the prompt, and the new version opens next time.
 */
export function WebUpdatePrompt() {
  const web = useServices().app.web;
  return web ? <UpdatePrompt web={web} /> : null;
}

function UpdatePrompt({ web }: { readonly web: WebShellService }) {
  const services = useServices();
  const ready = useObservable(web.updateReady);
  const [later, setLater] = useState(false);
  if (!ready || later) return null;
  return (
    <div role="status" aria-labelledby="ge-web-update-title" className="ge-web-update" data-testid="web-update">
      <div className="ge-web-update__text">
        <span id="ge-web-update-title" className="ge-web-update__title">
          A new version of GitEdit.md is ready
        </span>
        <span className="ge-web-update__body">
          {web.demo
            ? 'The demo starts over when it reloads: what you changed here is not kept.'
            : 'Your pages are saved. Reloading takes a moment and opens this page again.'}
        </span>
      </div>
      <div className="ge-web-update__actions">
        <Button variant="primary" size={32} hint="Press to reload the app in its new version" onPress={() => web.reloadToUpdate()}>
          Reload to update
        </Button>
        <Button variant="ghost" size={32} hint="Press to update the next time you open GitEdit.md" onPress={() => setLater(true)}>
          Later
        </Button>
        <span className="ge-grow" />
        <TextLink hint="Press to open the release notes on the website" onPress={() => void services.system.openExternal(RELEASE_NOTES_URL)}>
          What’s new
        </TextLink>
      </div>
    </div>
  );
}
