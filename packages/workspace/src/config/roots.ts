import { toRelPath, type RelPath } from '@gitedit/platform';

/*
 * Docs-root helpers without the YAML parser: the renderer's main thread needs them (recent repositories, Welcome)
 * and must not load `yaml` along with `config.ts`. Re-exported from `config.ts`.
 */

/** Normalizes a docs root: `docs/`, `./docs`, `/docs` → `docs`; `.`/`/`/`''` → `''`. `null` if it escapes the repo. */
export function normalizeRoot(input: string): RelPath | null {
  const s = input.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  try {
    return toRelPath(s);
  } catch {
    return null;
  }
}

/** Display label of a docs root: `docs/` or `repo root` (Setup, Welcome chips, tree header). */
export function docsRootLabel(root: RelPath): string {
  return root === '' ? 'repo root' : `${root}/`;
}
