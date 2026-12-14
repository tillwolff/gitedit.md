import { Banner, Button } from '@gitedit/ui';
import type { WebShellService } from '../services/types';

/**
 * The demo repository's banner in the web app (WebEditorDemo board): the website's demo (`/demo`) lives only in this
 * browser and has nowhere to push. "Start over" puts it back the way it started; "Open your own repository" leaves it.
 */
export function DemoBanner({ web }: { readonly web: WebShellService }) {
  return (
    <Banner
      variant="neutral"
      icon="flask"
      title="Demo repository."
      actions={
        <>
          <Button variant="ghost" size={30} hint="Press to put the demo back the way it started" onPress={() => web.startOverDemo()}>
            Start over
          </Button>
          <Button size={30} hint="Press to leave the demo and open a repository of your own" onPress={() => web.leaveDemo()}>
            Open your own repository
          </Button>
        </>
      }
    >
      Edit, commit, branch and merge as you like. It lives only in this browser and has nowhere to push.
    </Banner>
  );
}
