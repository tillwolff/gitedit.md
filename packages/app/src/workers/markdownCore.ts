import { isGitEditError, throwIfAborted, type RelPath } from '@gitedit/platform';
import { createPingHandler } from '@gitedit/rpc';
import { createPageRenderer, createShikiHighlighter, defaultClassifyLink, gitEditAssetUrl, type PageRenderer, type RenderedLinkKind } from '@gitedit/render';
import { buildFilePreview, compareTables, fileText, type BuildPreviewOptions, type FileContent } from '@gitedit/preview';
import {
  applyResolutions,
  buildMergeDocument,
  buildMergeDocumentFromMarkers,
  computeSourceDiff,
  diffMarkdown,
  linkChanges,
  toRenderedDiffBlocks,
  toSourceDiffRows,
} from '@gitedit/diff';
import { resolveHref, type LinkTarget } from '@gitedit/workspace';
import { scanConflicts } from '@gitedit/checks';
import type { MarkdownWorkerApi, PageDiffData } from './api';

/**
 * The markdown worker (IMPLEMENTATION 2.3, 3.5, 3.6): `@gitedit/render`'s page renderer with its per-block cache
 * (Read mode, the Source split preview, time travel), the rendered + source diff engine of `@gitedit/diff`, and the
 * converted previews of files that are not pages (`@gitedit/preview`, D-40), highlighted by the pages' Shiki.
 *
 * Render hooks: links are classified with the workspace resolver (`resolveHref`) against the repository's file
 * list, which the renderer main thread forwards from the workspace worker (`setFiles`); assets resolve to
 * `gitedit-asset://<repoId>/<rev|worktree>/<path>`. Both results are part of the block cache keys, so a new file
 * list only re-renders the blocks whose links changed.
 *
 * git's conflict markers (FR-GIT-03, FR-GIT-07): the renderer finds them with the checks' `scanConflicts`
 * (FR-CHECK-18), so Read and the split preview show each region between them as its lines exactly where the checks
 * report a conflict (a marker example in a fenced code block, a setext underline or a long `=====` rule stay Markdown).
 * In a file git reports as conflicted (`conflicted` on the request) marker lines of the page's length left without
 * their region are git's too, shown as leftover lines.
 */
export interface MarkdownWorkerOptions {
  /** Asset URL scheme (default: `gitEditAssetUrl`, the desktop `gitedit-asset://` scheme). */
  readonly assetUrl?: (repoId: string, rev: string | null, path: RelPath) => string;
  /** Skip highlighting (tests that do not need Shiki). */
  readonly code?: null;
}

export function createMarkdownWorkerApi(o: MarkdownWorkerOptions = {}): MarkdownWorkerApi {
  const assetUrlOf = o.assetUrl ?? gitEditAssetUrl;
  let repo: { repoId: string; docsRoot: RelPath } | null = null;
  let filesVersion = -1;
  let files: Set<RelPath> | null = null;
  let dirs: Set<RelPath> = new Set();
  let lower: Map<string, RelPath> = new Map();

  const exists = (p: RelPath): boolean | 'dir' | { caseMismatch: RelPath; dir?: boolean } => {
    if (!files) return true;
    if (files.has(p)) return true;
    const clean = p.replace(/\/+$/, '');
    if (clean === '' || dirs.has(clean)) return 'dir';
    const twin = lower.get(clean.toLowerCase());
    if (twin !== undefined) return { caseMismatch: twin, ...(dirs.has(twin) ? { dir: true } : {}) };
    return false;
  };

  const classify = (from: RelPath, href: string): { kind: RenderedLinkKind; target: string | null } => {
    if (!files) return defaultClassifyLink(from, href);
    let t: LinkTarget;
    try {
      t = resolveHref(from, href, exists);
    } catch {
      return defaultClassifyLink(from, href);
    }
    switch (t.kind) {
      case 'page':
        return t.exists ? { kind: 'internal-page', target: t.path } : { kind: 'broken', target: t.path };
      case 'folder':
        return t.exists ? { kind: 'internal-page', target: t.path } : { kind: 'broken', target: t.path };
      case 'asset':
        return t.exists ? { kind: 'internal-asset', target: t.path } : { kind: 'broken', target: t.path };
      case 'anchor':
        return { kind: 'anchor', target: t.anchor };
      case 'external':
        return { kind: 'external', target: null };
      default:
        return { kind: 'broken', target: null };
    }
  };

  // One highlighter for pages and file previews: grammars load once.
  const code = o.code === null ? null : createShikiHighlighter();
  const previewOptions = (signal: AbortSignal | undefined): BuildPreviewOptions => ({
    ...(code ? { highlight: (text: string, language: string) => code.highlight(text, language) } : {}),
    ...(signal ? { signal } : {}),
  });

  let renderer: PageRenderer | null = null;
  const pipeline = (): PageRenderer =>
    (renderer ??= createPageRenderer({
      hooks: {
        classifyLink: classify,
        assetUrl: (path, rev) => (repo ? assetUrlOf(repo.repoId, rev, path) : path),
      },
      code,
      conflicts: (text, markerSize, conflicted) => scanConflicts(text, markerSize, { conflicted: conflicted ?? false }),
    }));

  return {
    ...createPingHandler('markdown-worker'),
    async setRepository(next) {
      if (next?.repoId !== repo?.repoId) {
        files = null;
        dirs = new Set();
        lower = new Map();
        filesVersion = -1;
      }
      repo = next ? { repoId: next.repoId, docsRoot: next.docsRoot } : null;
    },
    async setFiles(version, paths) {
      if (version < filesVersion) return;
      filesVersion = version;
      files = new Set(paths);
      dirs = new Set();
      lower = new Map();
      for (const p of paths) {
        lower.set(p.toLowerCase(), p);
        let i = p.lastIndexOf('/');
        while (i > 0) {
          const d = p.slice(0, i);
          if (dirs.has(d)) break;
          dirs.add(d);
          lower.set(d.toLowerCase(), d);
          i = d.lastIndexOf('/');
        }
      }
    },
    async render(req, ro) {
      throwIfAborted(ro?.signal);
      return pipeline().render(
        {
          path: req.path,
          text: req.text,
          rev: req.rev,
          theme: req.theme,
          ...(req.variant ? { variant: req.variant } : {}),
          ...(req.sourceOffsets !== undefined ? { sourceOffsets: req.sourceOffsets } : {}),
          ...(req.conflictMarkerSize !== undefined ? { conflictMarkerSize: req.conflictMarkerSize } : {}),
          ...(req.conflicted ? { conflicted: true } : {}),
        },
        ro?.signal ? { signal: ro.signal } : undefined,
      );
    },
    async prewarm() {
      await pipeline().prewarm();
    },
    async diffPage(req, ro): Promise<PageDiffData> {
      throwIfAborted(ro?.signal);
      const ignoreWhitespace = req.ignoreWhitespace ?? false;
      const page = diffMarkdown(req.oldText, req.newText, { ignoreWhitespace, path: req.path, ...(ro?.signal ? { signal: ro.signal } : {}) });
      const model = computeSourceDiff(req.oldText ?? '', req.newText ?? '', { ignoreWhitespace });
      const source = toSourceDiffRows(model);
      return {
        additions: model.additions,
        deletions: model.deletions,
        changes: linkChanges(page, source),
        rendered: toRenderedDiffBlocks(page),
        source,
        frontMatter: page.frontMatter,
      };
    },
    async mergeDocument(input) {
      return 'markers' in input ? buildMergeDocumentFromMarkers(input.markers) : buildMergeDocument(input);
    },
    async mergeResult(doc, resolutions) {
      return applyResolutions(doc, resolutions);
    },
    async previewFile(req, ro) {
      return buildFilePreview(req.path, req.bytes, previewOptions(ro?.signal));
    },
    async compareFiles(req, ro) {
      const side = (bytes: Uint8Array | null): Promise<FileContent | null> =>
        bytes ? buildFilePreview(req.path, bytes, previewOptions(ro?.signal)) : Promise.resolve(null);
      const [old, next] = await Promise.all([side(req.old), side(req.new)]);
      const isTable = (c: FileContent | null) => c === null || c.kind === 'table';
      const tables =
        isTable(old) && isTable(next) && (old ?? next) !== null
          ? compareTables(old?.kind === 'table' ? old.sheets : null, next?.kind === 'table' ? next.sheets : null)
          : null;
      return { old, new: next, tables };
    },
    async fileText(req, ro) {
      try {
        return await fileText(req.path, req.bytes, ro?.signal ? { signal: ro.signal } : {});
      } catch (err) {
        // A damaged or too large file has no text to compare; its Preview says why.
        if (isGitEditError(err, 'CANCELLED')) throw err;
        return null;
      }
    },
  };
}
