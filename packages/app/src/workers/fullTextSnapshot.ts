import type { RepoId } from '@gitedit/platform';
import type { FullTextDocument, FullTextHeading } from '@gitedit/search';

/**
 * The full-text index kept between sessions (F36, FR-SRCH-01, D-32): every indexed page as the index got it, with the
 * blob oid its text came from, in app data (`repo/<RepoId>/search-index`, never the repository, FR-GIT-11). On open
 * the workspace worker loads it before the first search, then reads again only the pages whose oid changed or that
 * had none (changed in the working tree), so the first search after a start answers at once.
 */

/**
 * Bump when the snapshot's format changes. A change of `searchDocument`'s output drops older snapshots by itself: each
 * carries `probe`, the worker's `searchDocument` of a fixed page, which has to match.
 */
export const FULL_TEXT_SNAPSHOT_VERSION = 1;
/**
 * Pages larger in total are not kept (the index is rebuilt each time, as before): 32 M characters of text. The host
 * reads and writes the snapshot as one JSON file, so a much larger one would hold up its other calls.
 */
export const FULL_TEXT_SNAPSHOT_MAX_CHARS = 32 * 1024 * 1024;

export const fullTextSnapshotKey = (repoId: RepoId | string) => `repo/${repoId}/search-index`;

/** One page: path, blob oid (`null` = read from the working tree), title, text, headings, tags, status, lang. */
export type SnapshotPage = readonly [
  path: string,
  oid: string | null,
  title: string,
  text: string,
  headings: readonly (readonly [offset: number, text: string, anchor: string])[],
  tags: readonly string[],
  status: string | null,
  lang: string | readonly string[] | null,
];

export interface FullTextSnapshot {
  readonly v: number;
  /** `searchDocument` of a fixed page, as JSON (see {@link FULL_TEXT_SNAPSHOT_VERSION}). */
  readonly probe: string;
  /** The tree filter and title source the pages were indexed with (`fullTextKeyOf` in the worker). */
  readonly key: string;
  readonly pages: readonly SnapshotPage[];
}

export function snapshotPage(doc: FullTextDocument, oid: string | null): SnapshotPage {
  return [
    doc.path,
    oid,
    doc.title,
    doc.text,
    (doc.headings ?? []).map((h) => [h.offset, h.text, h.anchor] as const),
    doc.tags ?? [],
    doc.status ?? null,
    doc.lang ?? null,
  ];
}

/** The pages of a stored snapshot, or `null` when it is missing, of another version, probe or key, or damaged. */
export function readSnapshot(value: unknown, key: string, probe: string): { readonly doc: FullTextDocument; readonly oid: string | null }[] | null {
  if (typeof value !== 'object' || value === null) return null;
  const s = value as Partial<FullTextSnapshot>;
  if (s.v !== FULL_TEXT_SNAPSHOT_VERSION || s.probe !== probe || s.key !== key || !Array.isArray(s.pages)) return null;
  const out: { doc: FullTextDocument; oid: string | null }[] = [];
  for (const p of s.pages as unknown[]) {
    if (!Array.isArray(p) || p.length !== 8) return null;
    const [path, oid, title, text, headings, tags, status, lang] = p as unknown[];
    if (typeof path !== 'string' || typeof title !== 'string' || typeof text !== 'string') return null;
    if (!(oid === null || typeof oid === 'string') || !(status === null || typeof status === 'string')) return null;
    if (!Array.isArray(headings) || !Array.isArray(tags) || !tags.every((t) => typeof t === 'string')) return null;
    if (!(lang === null || typeof lang === 'string' || (Array.isArray(lang) && lang.every((l) => typeof l === 'string')))) return null;
    const hs: FullTextHeading[] = [];
    for (const h of headings as unknown[]) {
      if (!Array.isArray(h) || typeof h[0] !== 'number' || typeof h[1] !== 'string' || typeof h[2] !== 'string') return null;
      if (!Number.isInteger(h[0]) || h[0] < 0 || h[0] > text.length) return null;
      hs.push({ offset: h[0], text: h[1], anchor: h[2] });
    }
    out.push({ doc: { path, title, text, headings: hs, tags: tags as string[], status, lang: lang as string | string[] | null }, oid });
  }
  return out;
}
