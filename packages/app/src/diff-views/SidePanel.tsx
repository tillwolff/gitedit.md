import type { ReactNode } from 'react';
import { Button } from '@gitedit/ui';
import { isMarkdownPath } from '@gitedit/workspace';
import { useObservable, useServices } from '../services/context';
import type { AppServices, RepoPath } from '../services/types';
import { navigate } from '../router';
import './side-panel.css';

/**
 * The 280 px side panel shell of Changes and Compare: `#FAFAFA`, right hairline,
 * 56 px back row "← Pages". It replaces the page tree while the screen is open; "Pages" returns to the tree.
 */
export function DiffSidePanel({ label, children, backTo }: { readonly label: string; readonly children: ReactNode; readonly backTo?: RepoPath | null }) {
  const services = useServices();
  const repo = useObservable(services.repositories.current);
  return (
    <section aria-label={label} className="ge-dsp">
      <div className="ge-dsp__back">
        <Button
          variant="ghost"
          size={32}
          icon="arrow-left"
          iconSize={16}
          hint="Press to go back to the pages"
          onPress={() => void backToPages(services, backTo ?? null, repo?.docsRoot ?? '')}
        >
          Pages
        </Button>
      </div>
      {children}
    </section>
  );
}

/**
 * "← Pages": the given page (the selected file's page) when it is a Markdown page, else the docs-root home page
 * (`workspace.resolveRoute(docsRoot)`), else the docs root README.
 */
async function backToPages(services: AppServices, preferred: RepoPath | null, docsRoot: RepoPath): Promise<void> {
  if (preferred && isMarkdownPath(preferred)) {
    navigate({ screen: 'page', path: preferred });
    return;
  }
  try {
    const t = await services.workspace.resolveRoute(docsRoot);
    if (t.kind === 'page') return navigate({ screen: 'page', path: t.path });
    if (t.kind === 'folder-index') return navigate({ screen: 'folder', path: t.folder });
  } catch {
    // fall through
  }
  navigate({ screen: 'page', path: docsRoot ? `${docsRoot}/README.md` : 'README.md' });
}
