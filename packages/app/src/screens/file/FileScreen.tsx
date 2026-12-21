import { shortOid } from '@gitedit/text';
import { Button, Chip, Icon, IconButton } from '@gitedit/ui';
import { isGitEditError } from '@gitedit/platform';
import { useObservable, useQuery, useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import { previewTypeOf } from '../../services/fileTypes';
import type { RepoPath } from '../../services/types';
import { navigate } from '../../router';
import { AppShell, PageHeader } from '../../shell/AppShell';
import { Breadcrumb } from '../../components/Breadcrumb';
import { fileIcon, fileSummary, FileView, Loading } from '../../files/FileView';
import { useFilePreview } from '../../files/useFilePreview';
import { mayHaveEarlierVersion } from '../../tree/model';
import './file.css';

/** Kinds that use the full width of the content area (wide tables, PDF pages, long code lines). */
const WIDE = new Set(['table', 'spreadsheet', 'pdf', 'code', 'text']);

/**
 * The File screen (FR-ASSET-12, D-40; not designed, follows the diagram viewer): a file that is not a page, opened from
 * the page tree, from a link in a page, or from a diff, shown read-only. Header: breadcrumb, **Compare with previous
 * version** (FR-DIFF-02 for files; disabled for a file never committed), Reveal in file manager. Body: the kind line (`PDF document · 3.2 MB` and the
 * path), the file name and the viewer for its kind. `rev` shows that version (`Version 5b20d4e` with a way back to
 * the current one). A file that changed on disk is read again when its row in the tree changes.
 */
export function FileScreen({ path, rev }: { readonly path: RepoPath; readonly rev: string | null }) {
  const services = useServices();
  const tree = useObservable(services.workspace.tree);
  // The row's identity changes with its status and size: the file changed, read it again.
  const node = rev === null ? (tree?.nodes.get(path) ?? null) : null;
  const crumbs = useQuery(() => services.workspace.breadcrumbs(path), [path]);
  const preview = useFilePreview({ path, rev }, [node]);
  const name = path.slice(path.lastIndexOf('/') + 1);
  const type = preview.status === 'ready' ? preview.value.type : previewTypeOf(path);
  // Word and PowerPoint files in the viewer frame are pages too (D-40): as wide as a PDF.
  const wide = WIDE.has(type.kind) || (preview.status === 'ready' && preview.value.content.kind === 'office');
  const shortRev = rev && /^[0-9a-f]{7,}$/i.test(rev) ? shortOid(rev) : rev;

  let body;
  if (preview.status === 'loading') body = <Loading label={`Loading ${name}`} />;
  else if (preview.status === 'error') {
    const missing = isGitEditError(preview.error, 'NOT_FOUND');
    const g = describeError(preview.error);
    body = (
      <div className="ge-file-view__message" role="alert">
        <strong>{missing ? (rev ? 'Not in this version' : 'This file is gone') : g.title}</strong>
        <span>{missing ? (rev ? `${name} did not exist in this version.` : `${name} was moved or deleted.`) : g.message}</span>
        {!missing ? (
          <Button size={32} onPress={preview.refresh}>
            Try again
          </Button>
        ) : null}
      </div>
    );
  } else body = <FileView view={preview.value} variant="page" />;

  return (
    <AppShell>
      <div className="ge-file-view" data-testid="screen-file">
        <PageHeader>
          {crumbs.status === 'ready' && crumbs.value.length ? <Breadcrumb items={crumbs.value} /> : <span className="ge-crumbs">{name}</span>}
          {rev ? (
            <Button icon="arrow-left" iconSize={15} hint={`Press to show ${name} as it is now`} onPress={() => navigate({ screen: 'file', path })}>
              Current version
            </Button>
          ) : (
            <Button
              icon="git-compare"
              iconSize={15}
              hint={`Press to compare ${name} with its previous version`}
              // A file never committed has no earlier version (like the page menu, FR-DIFF-02).
              isDisabled={node !== null && !mayHaveEarlierVersion(node)}
              onPress={() => navigate({ screen: 'compare', scope: path })}
            >
              Compare with previous version
            </Button>
          )}
          {services.app.info.capabilities.revealInFileManager && rev === null ? (
            <IconButton
              icon="folder"
              label="Reveal in file manager"
              hint="Press to show the file in the file manager"
              onPress={() => void services.system.revealInFileManager(path).catch(() => {})}
            />
          ) : null}
        </PageHeader>
        <div className="ge-file-view__scroll">
          <article className={wide ? 'ge-file-view__article is-wide' : 'ge-file-view__article'} aria-label={name}>
            <div className="ge-file-view__kind" data-testid="file-kind">
              <Icon name={fileIcon(type.kind)} size={15} strokeWidth={1.8} />
              <span>{preview.status === 'ready' ? fileSummary(preview.value) : type.label}</span>
              <span className="ge-file-view__path" title={path}>
                {path}
              </span>
              {shortRev ? <Chip variant="label">{`Version ${shortRev}`}</Chip> : null}
            </div>
            <h1 className="ge-file-view__title">{name}</h1>
            <p className="ge-file-view__hint">
              {preview.status === 'ready' && preview.value.content.kind === 'office'
                ? `Read only. GitEdit.md shows the ${preview.value.content.format === 'docx' ? 'document' : 'slides'} as ${preview.value.content.format === 'docx' ? 'Word' : 'PowerPoint'} lays them out; fonts it does not have are replaced. Change the file in ${preview.value.content.format === 'docx' ? 'Word' : 'PowerPoint'}.`
                : 'Read only. GitEdit.md shows this file; change it in the app you made it with.'}
            </p>
            <div className="ge-file-view__body">{body}</div>
          </article>
        </div>
      </div>
    </AppShell>
  );
}
