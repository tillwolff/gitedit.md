import type { ReactNode } from 'react';
import { isGitEditError } from '@gitedit/platform';
import { svgDataUrl } from '@gitedit/drawio/dom';
import { Spinner } from '@gitedit/ui';
import type { AppServices, RepoPath } from '../../services/types';
import { ComparePanes, type ComparePane } from './CompareDialog';

/**
 * Before/after pictures of a diagram in a compare dialog (D-28: the diagram drafts earlier versions kept, NFR-05).
 * Pictures are `<img>`s of `data:` URLs or `gitedit-asset://` URLs (no HTML sink, Trusted Types untouched):
 *
 * - the version on disk ({@link diskPicture}): the file's own image for `.drawio.svg` / `.drawio.png` (it shows the
 *   export page, FR-DIO-07), or the first page rendered by the hidden draw.io instance for a plain `.drawio`;
 * - a version that only exists as XML (a draft; {@link xmlPicture}): its first page, rendered by `diagrams.renderSvg`
 *   (light theme).
 */
export type DiagramPictureState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly url: string }
  /** Nothing to show on this side: "New diagram, not saved yet", "Deleted on disk". */
  | { readonly status: 'none'; readonly text: string }
  | { readonly status: 'error'; readonly message: string };

/** The file on disk now: its image (or rendered first page), its blob and XML; `null` when the file does not exist. */
export interface DiskPicture {
  readonly url: string;
  readonly oid: string;
  readonly xml: string;
  /** `image`: the file's own image (the export page); `first-page`: rendered from the XML (plain `.drawio`). */
  readonly shows: 'image' | 'first-page';
}

export async function diskPicture(services: AppServices, path: RepoPath, signal?: AbortSignal): Promise<DiskPicture | null> {
  let file;
  try {
    file = await services.diagrams.open(path);
  } catch (err) {
    if (isGitEditError(err) && err.code === 'NOT_FOUND') return null;
    throw err;
  }
  if (file.format === 'drawio') {
    const svg = await services.diagrams.renderSvg(file.xml, signal ? { signal } : {});
    return { url: svgDataUrl(svg), oid: file.oid, xml: file.xml, shows: 'first-page' };
  }
  return { url: versionedImageUrl(services.pages.assetUrl(path), file.oid), oid: file.oid, xml: file.xml, shows: 'image' };
}

/** The first page of diagram XML as a `data:image/svg+xml` URL (the hidden render instance). */
export async function xmlPicture(services: AppServices, xml: string, signal?: AbortSignal): Promise<string> {
  return svgDataUrl(await services.diagrams.renderSvg(xml, signal ? { signal } : {}));
}

/** An asset URL that changes with the file's content (`?v=<oid>`; the asset scheme accepts exactly this query). */
function versionedImageUrl(url: string, oid: string): string {
  if (url.startsWith('data:') || url === '') return url;
  const q = url.indexOf('?');
  return `${q < 0 ? url : url.slice(0, q)}?v=${oid.slice(0, 12)}`;
}

/** What a failed picture says (no draw.io in this shell, a file without a diagram, …). */
export function pictureError(err: unknown): string {
  if (isGitEditError(err) && err.code === 'UNSUPPORTED') return 'This diagram cannot be shown here: the diagram editor is not available.';
  if (isGitEditError(err) || err instanceof Error) return err.message;
  return 'The diagram could not be shown.';
}

/** One picture, centred on a light canvas (diagrams are exported in the light theme, Q-36), or its state. */
export function DiagramPicture({ state, alt, testId }: { readonly state: DiagramPictureState; readonly alt: string; readonly testId?: string }) {
  let body: ReactNode;
  switch (state.status) {
    case 'loading':
      body = <Spinner size={16} label={`Rendering ${alt}`} />;
      break;
    case 'ready':
      body = <img className="ge-compare-picture__img" src={state.url} alt={alt} data-testid={testId} draggable={false} />;
      break;
    case 'none':
      body = <span className="ge-compare-picture__note">{state.text}</span>;
      break;
    case 'error':
      body = (
        <span className="ge-compare-picture__note" role="alert">
          {state.message}
        </span>
      );
      break;
  }
  return (
    <div className="ge-compare-picture" data-status={state.status} data-testid={testId ? `${testId}-frame` : undefined}>
      {body}
    </div>
  );
}

/** Two pictures side by side ({@link ComparePanes}) with an optional note above them. */
export function DiagramComparePanes({
  left,
  right,
  notice,
}: {
  readonly left: Omit<ComparePane, 'content'> & { readonly picture: DiagramPictureState; readonly testId?: string };
  readonly right: Omit<ComparePane, 'content'> & { readonly picture: DiagramPictureState; readonly testId?: string };
  readonly notice?: ReactNode;
}) {
  const pane = (p: typeof left): ComparePane => ({
    label: p.label,
    ...(p.detail !== undefined ? { detail: p.detail } : {}),
    content: <DiagramPicture state={p.picture} alt={p.label} {...(p.testId !== undefined ? { testId: p.testId } : {})} />,
  });
  return (
    <div className="ge-compare-page" data-testid="diagram-compare">
      {notice ? <div className="ge-compare-page__notice">{notice}</div> : null}
      <ComparePanes left={pane(left)} right={pane(right)} />
    </div>
  );
}
