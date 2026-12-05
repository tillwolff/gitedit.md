import { useEffect } from 'react';
import { diagramFormatOf } from '@gitedit/drawio';
import { useObservable, useServices } from '../services/context';
import type { RepoPath } from '../services/types';
import { assetChanged } from '../services/assetVersions';

/** What a view of a diagram file shows: its picture, or why there is none. */
export type DiagramPicture =
  | { readonly kind: 'image'; readonly url: string }
  | { readonly kind: 'rendering' }
  | { readonly kind: 'not-diagram' }
  | { readonly kind: 'failed'; readonly message: string };

/**
 * The picture of a draw.io file (FR-DIO-01, FR-DIO-05, FR-DIO-06), for the diagram viewer screen and the read-only
 * viewer overlay: the file itself for `.drawio.svg` / `.drawio.png` (at `rev`, or the working tree with the version
 * token of a change in this window), the rendered first page for a plain `.drawio` (hidden render instance,
 * `diagrams.preview`; working tree only, rendered again after a write).
 */
export function useDiagramPicture(path: RepoPath, rev: string | null = null): DiagramPicture {
  const services = useServices();
  const format = diagramFormatOf(path);
  // Re-render after a write in this window or a change on disk: `pages.assetUrl` then carries the new cache-busting token
  // (FR-DIO-05, FR-REPO-09).
  useObservable(services.pages.assetVersions);
  const previews = useObservable(services.diagrams.previews);
  const plain = format === 'drawio';

  useEffect(() => {
    if (!plain || rev !== null) return;
    void services.diagrams.preview(path);
    // Rendered again when this file was written or changed on disk (not when another diagram was; D-36).
    let seen = services.pages.assetVersions.get();
    return services.pages.assetVersions.subscribe((v) => {
      const changed = assetChanged(seen, v, path);
      seen = v;
      if (changed) void services.diagrams.preview(path);
    });
  }, [services, path, plain, rev]);

  if (format === null) return { kind: 'not-diagram' };
  if (!plain) return { kind: 'image', url: services.pages.assetUrl(path, rev) };
  if (rev !== null) return { kind: 'failed', message: 'Plain .drawio files of older versions cannot be shown here.' };
  const preview = previews.get(path);
  if (!preview || preview.status === 'rendering') return { kind: 'rendering' };
  if (preview.status === 'error')
    return {
      kind: 'failed',
      message:
        preview.code === 'UNSUPPORTED'
          ? 'The diagram cannot be shown here because the diagram editor is not available.'
          : `The diagram could not be shown. ${preview.message}`,
    };
  return { kind: 'image', url: preview.url };
}
