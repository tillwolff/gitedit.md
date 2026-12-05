import { useQuery, useServices } from '../services/context';
import type { FileVersion, Invalidation } from '../services/types';
import { sameAssetPath } from '../services/assetVersions';

/**
 * One version of a file through `files.preview`; `extra` refetches with the version. The working tree's version is read
 * again when the file changed on disk (FR-REPO-09): its media URL then carries a new cache-busting token, a PDF or an
 * Office file new bytes.
 */
export function useFilePreview(version: FileVersion, extra: readonly unknown[] = []) {
  const services = useServices();
  return useQuery(
    (signal) => services.files.preview(version, { signal }),
    [version.path, version.rev, ...extra],
    (i) => changedOnDisk(i, version),
  );
}

/** Both versions of a file through `files.compare` (a working-tree side is read again when the file changed on disk). */
export function useFileCompare(old: FileVersion | null, next: FileVersion | null) {
  const services = useServices();
  return useQuery(
    (signal) => services.files.compare(old, next, { signal }),
    [old?.path, old?.rev, next?.path, next?.rev],
    (i) => changedOnDisk(i, old) || changedOnDisk(i, next),
  );
}

/** A file changed in the working tree (`page` invalidations name every file that changed on disk). */
function changedOnDisk(i: Invalidation, v: FileVersion | null): boolean {
  return v !== null && v.rev === null && i.scope === 'page' && sameAssetPath(i.path, v.path);
}
