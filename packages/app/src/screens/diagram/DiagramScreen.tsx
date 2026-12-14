import { diagramFormatOf } from '@gitedit/drawio';
import { Button, Icon, IconButton, Spinner } from '@gitedit/ui';
import { useQuery, useServices } from '../../services/context';
import { useRepositoryReadOnly } from '../../services/readOnly';
import type { RepoPath } from '../../services/types';
import { conversionFormat } from '../../services/diagramRendering';
import { AppShell, PageHeader } from '../../shell/AppShell';
import { Breadcrumb } from '../../components/Breadcrumb';
import { openDiagramEditor } from '../../overlays/diagramStore';
import { convertPlainDiagram } from '../../diagrams/actions';
import { useDiagramPicture } from '../../diagrams/useDiagramPicture';
import { useWarmDiagramEditor } from '../../diagrams/useWarmDiagramEditor';
import './diagram.css';

const FORMAT_LABEL = {
  drawio: 'Plain draw.io file',
  'drawio.svg': 'draw.io diagram · SVG',
  'drawio.png': 'draw.io diagram · PNG',
} as const;

/**
 * The diagram viewer (FR-DIO-01, FR-DIO-06; not designed, follows the Folder screen): what a draw.io file opened
 * from the page tree shows. Header: breadcrumb, **Edit diagram** (the diagram editor overlay; its hover or focus warms
 * the editor up, {@link useWarmDiagramEditor}) and, for a plain
 * `.drawio` file, **Convert to .drawio.svg**. Body: kind line, file name, and the picture: the file itself for
 * `.drawio.svg` / `.drawio.png` (reloaded after a save), the rendered first page for `.drawio` (hidden render
 * instance, `diagrams.preview`). Without draw.io (dev:web without the webapp, tests) a plain file shows a message.
 */
export function DiagramScreen({ path }: { readonly path: RepoPath }) {
  const services = useServices();
  const format = diagramFormatOf(path);
  const shown = useDiagramPicture(path);
  const warmEditor = useWarmDiagramEditor();
  const crumbs = useQuery(() => services.workspace.breadcrumbs(path), [path]);
  const name = path.slice(path.lastIndexOf('/') + 1);
  // Edit and Convert are not offered in a read-only repository (the web app's, D-60).
  const writable = useRepositoryReadOnly() === null;
  const canEdit = writable && services.diagrams.editorBase !== null && format !== null;
  const plain = format === 'drawio';
  const target = `.${conversionFormat(services.diagrams.defaultFormat())}`;

  const picture = (() => {
    switch (shown.kind) {
      case 'not-diagram':
        return <p className="ge-diagram-view__message">This file is not a draw.io diagram.</p>;
      case 'image':
        return <img className="ge-diagram-view__image" src={shown.url} alt={name} data-testid="diagram-view-image" />;
      case 'rendering':
        return (
          <div className="ge-diagram-view__message">
            <Spinner size={16} label="Rendering the diagram" />
            <span>Rendering the diagram…</span>
          </div>
        );
      case 'failed':
        return (
          <p className="ge-diagram-view__message" role="alert">
            {shown.message}
          </p>
        );
    }
  })();

  return (
    <AppShell>
      <div className="ge-diagram-view" data-testid="screen-diagram">
        <PageHeader>
          {crumbs.status === 'ready' && crumbs.value.length ? <Breadcrumb items={crumbs.value} /> : <span className="ge-crumbs">{name}</span>}
          {plain && canEdit ? (
            <Button
              icon="refresh"
              iconSize={15}
              hint={`Press to convert ${name} to ${target} and update the links`}
              onPress={() => void convertPlainDiagram(services, path)}
            >
              {`Convert to ${target}`}
            </Button>
          ) : null}
          {canEdit ? (
            <Button variant="primary" icon="shapes" iconSize={15} hint={`Press to edit ${name}`} {...warmEditor} onPress={() => openDiagramEditor(path)}>
              Edit diagram
            </Button>
          ) : null}
          {services.app.info.capabilities.revealInFileManager ? (
            <IconButton
              icon="folder"
              label="Reveal in file manager"
              hint="Press to show the file in the file manager"
              onPress={() => void services.system.revealInFileManager(path).catch(() => {})}
            />
          ) : null}
        </PageHeader>
        <div className="ge-diagram-view__scroll">
          <article className="ge-diagram-view__article">
            <div className="ge-diagram-view__kind">
              <Icon name="shapes" size={15} strokeWidth={1.8} /> {format ? FORMAT_LABEL[format] : 'File'} <span className="ge-diagram-view__path">{path}</span>
            </div>
            <h1 className="ge-diagram-view__title">{name}</h1>
            {plain ? (
              <p className="ge-diagram-view__intro">
                {`This file holds only the diagram, so GitHub and other viewers cannot show it as a picture. GitEdit renders its first page here. Convert it to ${target} to keep it visible everywhere; links to it are updated.`}
              </p>
            ) : null}
            <figure className="ge-diagram-view__figure" aria-label={`Diagram ${name}`}>
              {picture}
            </figure>
          </article>
        </div>
      </div>
    </AppShell>
  );
}
