import { basename, GitEditError, isGitEditError, throwIfAborted, type RelPath } from '@gitedit/platform';
import { transfer } from '@gitedit/rpc';
import { isMediaKind, isOfficeKind } from '@gitedit/preview';
import { tryDecode } from '@gitedit/text';
import { isMarkdownPath } from '@gitedit/workspace';
import type { FileVersion, PageDiffView } from '../types';
import { previewTypeOf } from '../fileTypes';
import type { GitCore } from './gitState';

/**
 * One side of a page diff: a revision (`rev` = commit sha, `HEAD` or `:` for the index), the working tree, text
 * already in hand (editor buffers, conflict stages), or nothing (the file does not exist on that side). Text sides
 * name the revision their images and diagrams come from (`assetRev`, e.g. `MERGE_HEAD` for a conflict stage);
 * without one they come from the working tree.
 */
export type DiffSide =
  | { readonly kind: 'rev'; readonly rev: string; readonly path: RelPath }
  | { readonly kind: 'worktree'; readonly path: RelPath }
  | { readonly kind: 'text'; readonly text: string; readonly path: RelPath; readonly assetRev?: string }
  | { readonly kind: 'none' };

/** The revision a side's embedded images and diagrams load from (`null` = working tree). */
function assetRevOf(side: DiffSide): string | null {
  if (side.kind === 'rev') return side.rev;
  if (side.kind === 'text') return side.assetRev ?? null;
  return null;
}

interface Loaded {
  /** Canonical text, `null` when missing or binary. */
  readonly text: string | null;
  readonly exists: boolean;
  readonly binary: boolean;
  readonly size: number | null;
  /** The bytes of a binary file, kept when its text is compared (Office files, FR-ASSET-14). */
  readonly bytes?: Uint8Array;
}

async function load(core: GitCore, side: DiffSide, signal?: AbortSignal, keepBytes = false): Promise<Loaded> {
  throwIfAborted(signal);
  const { ctx } = core;
  switch (side.kind) {
    case 'none':
      return { text: null, exists: false, binary: false, size: null };
    case 'text':
      return { text: side.text, exists: true, binary: false, size: null };
    case 'worktree': {
      if (isMarkdownPath(side.path)) {
        try {
          const f = await ctx.workspaceWorker.readPage(side.path);
          return { text: f.undecodable ? null : f.text, exists: true, binary: f.undecodable, size: null };
        } catch (err) {
          if (isGitEditError(err, 'NOT_FOUND')) return { text: null, exists: false, binary: false, size: null };
          throw err;
        }
      }
      const st = await core.host().fsStat(core.repoId(), side.path);
      if (!st) return { text: null, exists: false, binary: false, size: null };
      if (st.size > 2 * 1024 * 1024) return { text: null, exists: true, binary: true, size: st.size };
      const bytes = await core.host().fsReadFile(core.repoId(), side.path);
      const d = isTextLike(bytes) ? tryDecode(bytes) : null;
      return { text: d?.text ?? null, exists: true, binary: d === null, size: bytes.length, ...(d === null && keepBytes ? { bytes } : {}) };
    }
    case 'rev': {
      try {
        const { bytes } = await core.host().gitReadBlob(core.repoId(), side.rev, side.path);
        const d = isTextLike(bytes) ? tryDecode(bytes) : null;
        return { text: d?.text ?? null, exists: true, binary: d === null, size: bytes.length, ...(d === null && keepBytes ? { bytes } : {}) };
      } catch (err) {
        if (isGitEditError(err, 'NOT_FOUND', 'INVALID_REF')) return { text: null, exists: false, binary: false, size: null };
        throw err;
      }
    }
  }
}

/** NUL bytes in the first 8 KB mean binary (git's heuristic). */
function isTextLike(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8000);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return false;
  return true;
}

export interface PageDiffRequest {
  readonly path: RelPath;
  readonly oldPath?: RelPath;
  readonly old: DiffSide;
  readonly new: DiffSide;
  readonly left: PageDiffView['left'];
  readonly right: PageDiffView['right'];
  readonly chip: string | null;
  readonly displayPath: string;
  readonly title?: string;
  readonly ignoreWhitespace?: boolean;
  readonly signal?: AbortSignal;
}

/** The stored version a diff side shows, for `files.compare`: revisions and the working tree (not editor texts). */
function versionOf(side: DiffSide, l: Loaded): FileVersion | null {
  if (!l.exists) return null;
  if (side.kind === 'rev') return { path: side.path, rev: side.rev };
  if (side.kind === 'worktree') return { path: side.path, rev: null };
  return null;
}

/**
 * Builds a {@link PageDiffView} (FR-DIFF-03..11): both sides as canonical text, then the markdown worker's rendered +
 * source diff (`diffPage`, with the front matter property table). Images and other binary files get before/after
 * URLs (FR-DIFF-09) instead. Files that are not pages and have a preview (FR-ASSET-14, D-40) also carry both versions
 * (`file`) for the Preview view; Word, Excel and PowerPoint files are compared by their text in the Text view.
 */
export async function buildPageDiff(core: GitCore, req: PageDiffRequest): Promise<PageDiffView> {
  const type = isMarkdownPath(req.path) ? null : previewTypeOf(req.path);
  const office = type !== null && isOfficeKind(type.kind);
  // PDFs, images, video and audio never compare as text, even when their bytes happen to be text (SVG does).
  const media = type !== null && isMediaKind(type.kind) && !/\.svg$/i.test(req.path);
  const [a, b] = await Promise.all([load(core, req.old, req.signal, office), load(core, req.new, req.signal, office)]);
  if (!a.exists && !b.exists) throw new GitEditError('NOT_FOUND', `${basename(req.path)} has no version on either side.`, { details: { path: req.path } });
  const title = req.title ?? core.titleOf(req.path);
  const base = {
    title,
    path: req.path,
    displayPath: req.displayPath,
    ...(req.oldPath && req.oldPath !== req.path ? { oldPath: req.oldPath } : {}),
    chip: req.chip,
    left: req.left,
    right: req.right,
    assetRevs: { old: assetRevOf(req.old), new: assetRevOf(req.new) },
    // Code and other text files compare as source only; everything else that is not a page has a preview.
    ...(type && type.kind !== 'code' && type.kind !== 'text' ? { file: { kind: type.kind, old: versionOf(req.old, a), new: versionOf(req.new, b) } } : {}),
  };
  if (media || a.binary || b.binary || (!isMarkdownPath(req.path) && a.text === null && b.text === null)) {
    const url = (side: DiffSide, l: Loaded) => {
      if (!l.exists) return null;
      if (side.kind === 'rev') return core.pageService.assetUrl(side.path, side.rev);
      if (side.kind === 'worktree') return core.pageService.assetUrl(side.path, null);
      return null;
    };
    const binary = { oldUrl: url(req.old, a), newUrl: url(req.new, b), oldSize: a.exists ? a.size : null, newSize: b.exists ? b.size : null };
    const text = office ? await officeTextDiff(core, req, a, b) : null;
    return {
      ...base,
      additions: text?.additions ?? 0,
      deletions: text?.deletions ?? 0,
      changes: text ? text.changes.filter((c) => c.sourceId !== null).map((c) => ({ renderedId: null, sourceId: c.sourceId })) : [],
      rendered: [],
      source: text?.source ?? [],
      frontMatter: null,
      binary,
    };
  }
  throwIfAborted(req.signal);
  const d = await core.ctx.markdownWorker.diffPage(
    { path: req.path, oldText: a.exists ? (a.text ?? '') : null, newText: b.exists ? (b.text ?? '') : null, ignoreWhitespace: req.ignoreWhitespace ?? false },
    req.signal ? { signal: req.signal } : undefined,
  );
  return {
    ...base,
    additions: d.additions,
    deletions: d.deletions,
    changes: d.changes,
    rendered: d.rendered,
    source: d.source,
    frontMatter: d.frontMatter,
    binary: null,
  };
}

/** The text diff of two versions of a Word, Excel or PowerPoint file (FR-ASSET-14); `null` when neither has text. */
async function officeTextDiff(core: GitCore, req: PageDiffRequest, a: Loaded, b: Loaded) {
  const worker = core.ctx.markdownWorker;
  const opts = req.signal ? { signal: req.signal } : undefined;
  const textOf = (l: Loaded) => (l.bytes ? worker.fileText(transfer({ path: req.path, bytes: l.bytes }, [l.bytes.buffer]), opts) : Promise.resolve(null));
  const [oldText, newText] = await Promise.all([textOf(a), textOf(b)]);
  if (oldText === null && newText === null) return null;
  throwIfAborted(req.signal);
  return worker.diffPage(
    {
      path: `${req.path}.txt`,
      oldText: a.exists ? (oldText ?? '') : null,
      newText: b.exists ? (newText ?? '') : null,
      ignoreWhitespace: req.ignoreWhitespace ?? false,
    },
    opts,
  );
}
