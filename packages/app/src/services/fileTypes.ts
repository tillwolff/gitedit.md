import { fileTypeOf, type FileType } from '@gitedit/preview';
import type { RepoPath } from './types';

/**
 * What a file previews as (D-40), shared by the real and the mock FileService and the views: `fileTypeOf` of
 * `@gitedit/preview`, except that diagram images (`.drawio.svg`, `.drawio.png`) are the image they are and plain
 * `.drawio` files read as XML.
 */
export function previewTypeOf(path: RepoPath): FileType {
  const type = fileTypeOf(path);
  if (type.kind !== 'diagram') return type;
  return /\.drawio\.(svg|png)$/i.test(path) ? { ...type, kind: 'image' } : { ...type, kind: 'code', language: 'xml' };
}
